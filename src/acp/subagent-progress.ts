import type * as acp from "@agentclientprotocol/sdk";

export const SUBAGENT_WIDGET_KEY = "subagent-async";
const SNAPSHOT_PREFIX = "PI_SUBAGENT_ASYNC_JSON:";
const TITLE_LIMIT = 120;
const COMPLETED_STATES = new Set([
	"complete",
	"completed",
	"done",
	"succeeded",
]);
const FAILED_STATES = new Set([
	"failed",
	"error",
	"cancelled",
	"canceled",
	"stopped",
	"rejected",
	"partial",
	"detached",
	"aborted",
	"timeout",
	"timed_out",
	"skipped",
	"interrupted",
]);
const ACTIVE_STATES = new Set([
	"queued",
	"pending",
	"planned",
	"running",
	"started",
	"in_progress",
]);

export type SubagentRunStatus = "in_progress" | "completed" | "failed";

export interface SubagentActivity {
	state?: string;
	currentTool?: string;
	turnCount?: number;
	toolCount?: number;
	lastActivityAt?: number;
}

export interface SubagentRunNode {
	id: string;
	kind: string;
	label: string;
	state: string;
	startedAt?: number;
	endedAt?: number;
	activity?: SubagentActivity;
	progressText?: string;
	agent?: string;
	model?: string;
	thinking?: string;
	children?: SubagentRunNode[];
}

export interface SubagentSnapshot {
	kind: string;
	version: number;
	runs: SubagentRunNode[];
}

interface RunView {
	label: string;
	title: string;
	text: string;
	status: SubagentRunStatus;
	active: boolean;
}

interface SessionProgress {
	generation: number;
	lastProgressAt: number;
	runs: Map<string, RunView>;
	cards: Map<string, RunView>;
	launchLabels: Map<string, string>;
	runLabels: Map<string, string>;
}

const RUN_ID_PATTERN = /\[([0-9a-f]{8}-[0-9a-f-]{27,})\]/iu;

export function parseSubagentSnapshot(
	content: unknown,
): SubagentSnapshot | undefined {
	const first = Array.isArray(content) ? content[0] : undefined;
	if (typeof first !== "string" || !first.startsWith(SNAPSHOT_PREFIX)) {
		return undefined;
	}
	return parseSnapshotPayload(first.slice(SNAPSHOT_PREFIX.length));
}

function parseSnapshotPayload(payload: string): SubagentSnapshot | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(payload);
	} catch {
		return undefined;
	}
	if (!Array.isArray(asRecord(parsed).runs)) return undefined;
	return parsed as SubagentSnapshot;
}

export function toolStatusFor(state: string): SubagentRunStatus {
	const normalized = normalizeState(state);
	if (COMPLETED_STATES.has(normalized)) return "completed";
	if (FAILED_STATES.has(normalized)) return "failed";
	return "in_progress";
}

function normalizeState(state: string): string {
	return state.trim().toLowerCase().replace(/[-\s]+/gu, "_");
}

export function formatSubagentRun(node: SubagentRunNode): string {
	return formatNodeAtDepth(node, 0);
}

function formatNodeAtDepth(node: SubagentRunNode, depth: number): string {
	const indent = "  ".repeat(depth);
	const lines = [`${indent}${formatNodeLine(node)}`];
	const progress = optionalText(node.progressText);
	if (progress) lines.push(`${indent}  ${progress}`);
	for (const child of node.children ?? []) {
		if (!isRecord(child)) continue;
		lines.push(formatNodeAtDepth(child, depth + 1));
	}
	return lines.join("\n");
}

function formatNodeLine(node: SubagentRunNode): string {
	return [formatHeading(node), ...formatDetails(node)].join(" · ");
}

function formatHeading(node: SubagentRunNode): string {
	const label = runLabel(node);
	const state = runState(node);
	return state ? `${label} - ${state}` : label;
}

function formatDetails(node: SubagentRunNode): string[] {
	const activity = asRecord(node.activity);
	return [
		optionalText(node.agent),
		optionalText(node.model),
		formatCurrentTool(activity.currentTool),
		formatCount(activity.turnCount, "turns"),
		formatCount(activity.toolCount, "tools"),
	].filter((part): part is string => part !== undefined);
}

function formatCurrentTool(value: unknown): string | undefined {
	const tool = optionalText(value);
	return tool ? `now: ${tool}` : undefined;
}

function formatCount(value: unknown, unit: string): string | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	return `${value} ${unit}`;
}

export class SubagentProgressTracker {
	private readonly sessions = new Map<string, SessionProgress>();

	noteLaunch(sessionId: string, toolCallId: string, args: unknown): void {
		const label = optionalText(asRecord(args).label);
		if (!label) return;
		this.ensureSession(sessionId).launchLabels.set(toolCallId, label);
	}

	noteLaunchResult(
		sessionId: string,
		toolCallId: string,
		result: unknown,
	): void {
		const session = this.ensureSession(sessionId);
		const label = session.launchLabels.get(toolCallId);
		session.launchLabels.delete(toolCallId);
		const runId = launchedRunId(result);
		if (label && runId) session.runLabels.set(runId, label);
	}

	update(
		sessionId: string,
		snapshot: SubagentSnapshot | undefined,
		live: boolean,
	): acp.SessionNotification[] {
		const session = this.ensureSession(sessionId);
		const runs = new Map<string, RunView>();
		for (const run of snapshot?.runs ?? []) {
			if (!isRecord(run)) continue;
			const runId = optionalText(run.id);
			if (!runId) continue;
			runs.set(runId, renderRun(run, session.runLabels.get(runId)));
		}
		const finished = finishedRunIds(session.runs, runs);
		if (madeProgress(session.runs, runs)) session.lastProgressAt = Date.now();
		session.runs = runs;
		if (!live) return [];
		const updates: acp.SessionUpdate[] = [];
		for (const [runId, run] of runs) {
			const card = session.cards.get(runId);
			if (!card) {
				session.cards.set(runId, run);
				updates.push(createToolCall(runId, session.generation, run));
				continue;
			}
			if (!hasChanges(card, run)) continue;
			session.cards.set(runId, run);
			updates.push(createToolUpdate(runId, session.generation, run));
		}
		for (const runId of finished) {
			if (!session.cards.delete(runId)) continue;
			updates.push(createCompletedUpdate(runId, session.generation));
		}
		return toNotifications(sessionId, updates);
	}

	resume(sessionId: string): acp.SessionNotification[] {
		const session = this.sessions.get(sessionId);
		if (!session) return [];
		const updates: acp.SessionUpdate[] = [];
		for (const [runId, run] of session.runs) {
			if (run.status !== "in_progress") continue;
			if (session.cards.has(runId)) continue;
			session.cards.set(runId, run);
			updates.push(createToolCall(runId, session.generation, run));
		}
		return toNotifications(sessionId, updates);
	}

	pause(sessionId: string): acp.SessionNotification[] {
		const session = this.sessions.get(sessionId);
		if (!session) return [];
		const updates: acp.SessionUpdate[] = [];
		for (const [runId, card] of session.cards) {
			if (card.status !== "in_progress") continue;
			updates.push(
				createBackgroundUpdate(runId, session.generation, card.label),
			);
		}
		session.cards.clear();
		session.generation += 1;
		return toNotifications(sessionId, updates);
	}

	hasRunning(sessionId: string): boolean {
		const session = this.sessions.get(sessionId);
		if (!session) return false;
		for (const run of session.runs.values()) {
			if (run.active) return true;
		}
		return false;
	}

	msSinceProgress(sessionId: string): number {
		const session = this.sessions.get(sessionId);
		if (!session) return Number.POSITIVE_INFINITY;
		return Date.now() - session.lastProgressAt;
	}

	clear(sessionId: string): void {
		this.sessions.delete(sessionId);
	}

	private ensureSession(sessionId: string): SessionProgress {
		const existing = this.sessions.get(sessionId);
		if (existing) return existing;
		const session: SessionProgress = {
			generation: 0,
			lastProgressAt: Date.now(),
			runs: new Map(),
			cards: new Map(),
			launchLabels: new Map(),
			runLabels: new Map(),
		};
		this.sessions.set(sessionId, session);
		return session;
	}
}

function finishedRunIds(
	previous: Map<string, RunView>,
	current: Map<string, RunView>,
): string[] {
	const finished: string[] = [];
	for (const [runId, run] of previous) {
		if (current.has(runId)) continue;
		if (run.status !== "in_progress") continue;
		finished.push(runId);
	}
	return finished;
}

function launchedRunId(result: unknown): string | undefined {
	const record = asRecord(result);
	const details = asRecord(record.details);
	const id = optionalText(details.asyncId) ?? optionalText(details.runId);
	if (id) return id;
	const content = Array.isArray(record.content) ? record.content : [];
	for (const block of content) {
		const text = asRecord(block).text;
		if (typeof text !== "string") continue;
		const match = RUN_ID_PATTERN.exec(text);
		if (match) return match[1];
	}
	return undefined;
}

function renderRun(node: SubagentRunNode, launchLabel?: string): RunView {
	const label = launchLabel ?? displayLabel(node);
	return {
		label,
		title: truncateLine([label, ...titleStatus(node)].join(" · ")),
		text: formatSubagentRun(node),
		status: toolStatusFor(runState(node)),
		active: ACTIVE_STATES.has(normalizeState(runState(node))),
	};
}

function displayLabel(node: SubagentRunNode): string {
	const label = runLabel(node);
	const names = label.split(", ");
	if (names.length < 2 || new Set(names).size !== 1) return label;
	return `${names.length} ${names[0]}s`;
}

function titleStatus(node: SubagentRunNode): string[] {
	const children = (node.children ?? []).filter(isRecord);
	const leaves = leafNodes(node);
	const parts = [optionalText(node.state)];
	if (children.length > 1) {
		const done = children.filter(
			(child) => toolStatusFor(runState(child)) !== "in_progress",
		).length;
		parts.push(`${done}/${children.length} done`);
	}
	const tool = runningTool(node);
	if (tool) parts.push(`now: ${tool}`);
	parts.push(
		formatCount(sumActivity(leaves, "turnCount"), "turns"),
		formatCount(sumActivity(leaves, "toolCount"), "tools"),
	);
	return parts.filter((part): part is string => part !== undefined);
}

function leafNodes(node: SubagentRunNode): SubagentRunNode[] {
	const children = (node.children ?? []).filter(isRecord);
	if (!children.length) return [node];
	const leaves = children.flatMap(leafNodes);
	return hasActivity(node) && !leaves.some(hasActivity) ? [node] : leaves;
}

function hasActivity(node: SubagentRunNode): boolean {
	const activity = asRecord(node.activity);
	return (
		typeof activity.turnCount === "number" ||
		typeof activity.toolCount === "number"
	);
}

function sumActivity(
	nodes: SubagentRunNode[],
	key: "turnCount" | "toolCount",
): number | undefined {
	let total: number | undefined;
	for (const node of nodes) {
		const value = asRecord(node.activity)[key];
		if (typeof value !== "number" || !Number.isFinite(value)) continue;
		total = (total ?? 0) + value;
	}
	return total;
}

function runningTool(node: SubagentRunNode): string | undefined {
	if (toolStatusFor(runState(node)) !== "in_progress") return undefined;
	const own = optionalText(asRecord(node.activity).currentTool);
	if (own) return own;
	for (const child of node.children ?? []) {
		if (!isRecord(child)) continue;
		const tool = runningTool(child);
		if (tool) return tool;
	}
	return undefined;
}

function madeProgress(
	previous: Map<string, RunView>,
	current: Map<string, RunView>,
): boolean {
	if (previous.size !== current.size) return true;
	for (const [runId, run] of current) {
		const before = previous.get(runId);
		if (!before || hasChanges(before, run)) return true;
	}
	return false;
}

function hasChanges(card: RunView, run: RunView): boolean {
	return (
		card.title !== run.title ||
		card.text !== run.text ||
		card.status !== run.status
	);
}

function toNotifications(
	sessionId: string,
	updates: acp.SessionUpdate[],
): acp.SessionNotification[] {
	return updates.map((update) => ({ sessionId, update }));
}

function createToolCall(
	runId: string,
	generation: number,
	run: RunView,
): acp.SessionUpdate {
	return {
		sessionUpdate: "tool_call",
		toolCallId: cardId(runId, generation),
		title: run.title,
		kind: "other",
		status: run.status,
		content: [textContent(run.text)],
	};
}

function createToolUpdate(
	runId: string,
	generation: number,
	run: RunView,
): acp.SessionUpdate {
	return {
		sessionUpdate: "tool_call_update",
		toolCallId: cardId(runId, generation),
		title: run.title,
		status: run.status,
		content: [textContent(run.text)],
	};
}

function createCompletedUpdate(
	runId: string,
	generation: number,
): acp.SessionUpdate {
	return {
		sessionUpdate: "tool_call_update",
		toolCallId: cardId(runId, generation),
		status: "completed",
	};
}

function createBackgroundUpdate(
	runId: string,
	generation: number,
	label: string,
): acp.SessionUpdate {
	return {
		sessionUpdate: "tool_call_update",
		toolCallId: cardId(runId, generation),
		title: `${truncateLine(label)} (running in background)`,
		status: "completed",
	};
}

function cardId(runId: string, generation: number): string {
	return `pi-subagent-${runId}-${generation}`;
}

function truncateLine(value: string): string {
	const line = value.replace(/\s+/gu, " ").trim();
	if (line.length <= TITLE_LIMIT) return line;
	return `${line.slice(0, TITLE_LIMIT - 3)}...`;
}

function textContent(text: string): acp.ToolCallContent {
	return { type: "content", content: { type: "text", text } };
}

function runLabel(node: SubagentRunNode): string {
	return optionalText(node.label) ?? optionalText(node.id) ?? "subagent";
}

function runState(node: SubagentRunNode): string {
	return optionalText(node.state) ?? "";
}

function optionalText(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed ? trimmed : undefined;
}

function isRecord(value: unknown): value is SubagentRunNode {
	return typeof value === "object" && value !== null;
}

function asRecord(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null
		? (value as Record<string, unknown>)
		: {};
}
