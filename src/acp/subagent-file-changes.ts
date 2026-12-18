import { execFileSync } from "node:child_process";
import {
	closeSync,
	existsSync,
	openSync,
	readdirSync,
	readSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { piEventToAcpUpdates } from "../translators/pi-to-acp.js";
import { isDiffTool } from "./diff-artifacts.js";

const RUNS_DIR_NAME = "async-subagent-runs";
const EVENTS_FILE = "events.jsonl";
const DEFAULT_POLL_MS = 1000;
const MAX_READ_BYTES = 1_000_000;
const MAX_GIT_LOOKUPS_PER_DRAIN = 5;
const SAFE_RUN_ID = /^[A-Za-z0-9._-]+$/u;

export type SubagentRunOutcome = "running" | "completed" | "failed";

export interface SubagentRunRef {
	id: string;
	label: string;
	outcome: SubagentRunOutcome;
}

export interface SubagentFileChangesOptions {
	isLive(sessionId: string): boolean;
	useChildSessions(): boolean;
	send(notification: acp.SessionNotification): void;
	runsDirs?: () => string[];
	pollMs?: number;
}

interface Follower {
	runId: string;
	label: string;
	cwd: string;
	path: string | undefined;
	offset: number;
	rest: Buffer;
	outcome: SubagentRunOutcome;
	done: boolean;
	closed: boolean;
	announced: boolean;
}

export class SubagentFileChanges {
	private readonly sessions = new Map<string, Map<string, Follower>>();
	private timer: NodeJS.Timeout | undefined;
	private readonly committed = new Map<string, string | null>();
	private gitBudget = MAX_GIT_LOOKUPS_PER_DRAIN;

	constructor(private readonly options: SubagentFileChangesOptions) {}

	sync(sessionId: string, cwd: string, runs: SubagentRunRef[]): void {
		const followers = this.sessions.get(sessionId) ?? new Map();
		this.sessions.set(sessionId, followers);
		const seen = new Set<string>();
		for (const run of runs) {
			if (!SAFE_RUN_ID.test(run.id)) continue;
			seen.add(run.id);
			const existing = followers.get(run.id);
			const follower = existing ?? newFollower(run, cwd);
			follower.label = run.label;
			follower.outcome = run.outcome;
			follower.done = run.outcome !== "running";
			if (!follower.done) follower.closed = false;
			followers.set(run.id, follower);
		}
		for (const [runId, follower] of followers) {
			if (!seen.has(runId)) follower.done = true;
		}
		this.drain(sessionId);
		this.updateTimer();
	}

	drain(sessionId: string): void {
		const followers = this.sessions.get(sessionId);
		if (!followers) return;
		const childSessions = this.options.useChildSessions();
		if (childSessions || this.options.isLive(sessionId)) {
			this.gitBudget = MAX_GIT_LOOKUPS_PER_DRAIN;
			this.committed.clear();
			for (const follower of followers.values()) {
				if (follower.closed) continue;
				try {
					this.drainFollower(sessionId, follower, childSessions);
				} catch {
					follower.path = undefined;
					continue;
				}
				if (!follower.done) continue;
				follower.closed = true;
				if (childSessions && follower.announced) {
					this.announce(sessionId, follower, "idle");
				}
			}
		}
		this.updateTimer();
	}

	clear(sessionId: string): void {
		this.sessions.delete(sessionId);
		this.updateTimer();
	}

	dispose(): void {
		this.sessions.clear();
		this.updateTimer();
	}

	private drainFollower(
		sessionId: string,
		follower: Follower,
		childSessions: boolean,
	): void {
		follower.path ??= this.findEventsFile(follower.runId);
		if (!follower.path) return;
		for (const line of readNewLines(follower)) {
			const event = parseLine(line);
			if (!event) continue;
			if (event.type === "subagent.run.started") {
				if (typeof event.cwd === "string") follower.cwd = event.cwd;
				continue;
			}
			if (!isFileChangeEvent(event)) continue;
			this.addCommittedText(event);
			if (childSessions && !follower.announced) {
				this.announce(sessionId, follower, "running");
			}
			for (const notification of fileChangeUpdates(
				sessionId,
				follower,
				event,
				childSessions,
			)) {
				this.options.send(notification);
			}
		}
	}

	private announce(
		sessionId: string,
		follower: Follower,
		state: "running" | "idle",
	): void {
		follower.announced = true;
		const update: acp.SessionUpdate = {
			sessionUpdate: "subagent_update",
			sessionId: childSessionId(follower.runId),
			title: follower.label,
			cwd: follower.cwd,
			state:
				state === "running"
					? { state: "running" }
					: {
							state: "idle",
							stopReason: follower.outcome === "failed" ? "error" : "end_turn",
						},
		};
		this.options.send({ sessionId, update });
	}

	private addCommittedText(event: Record<string, unknown>): void {
		if (event.toolName !== "write" || event.type !== "tool_execution_start") {
			return;
		}
		const path = asRecord(event.args).path;
		if (typeof path !== "string") return;
		event.committedText = this.lookupCommitted(path);
	}

	private lookupCommitted(path: string): string | null | undefined {
		if (this.committed.has(path)) return this.committed.get(path);
		if (this.gitBudget <= 0) return undefined;
		this.gitBudget -= 1;
		const text = committedText(path);
		this.committed.set(path, text);
		return text;
	}

	private findEventsFile(runId: string): string | undefined {
		const dirs = this.options.runsDirs?.() ?? defaultRunsDirs();
		for (const dir of dirs) {
			const path = join(dir, runId, EVENTS_FILE);
			if (existsSync(path)) return path;
		}
		return undefined;
	}

	private hasOpenFollowers(): boolean {
		for (const followers of this.sessions.values()) {
			for (const follower of followers.values()) {
				if (!follower.closed) return true;
			}
		}
		return false;
	}

	private updateTimer(): void {
		const open = this.hasOpenFollowers();
		if (open && !this.timer) {
			this.timer = setInterval(() => {
				for (const sessionId of [...this.sessions.keys()]) {
					this.drain(sessionId);
				}
			}, this.options.pollMs ?? DEFAULT_POLL_MS);
			this.timer.unref();
			return;
		}
		if (open || !this.timer) return;
		clearInterval(this.timer);
		this.timer = undefined;
	}
}

function newFollower(run: SubagentRunRef, cwd: string): Follower {
	return {
		runId: run.id,
		label: run.label,
		cwd,
		path: undefined,
		offset: 0,
		rest: Buffer.alloc(0),
		outcome: run.outcome,
		done: false,
		closed: false,
		announced: false,
	};
}

export function defaultRunsDirs(): string[] {
	const configured = process.env.PI_SUBAGENTS_TEMP_ROOT?.trim();
	if (configured) return [join(configured, RUNS_DIR_NAME)];
	const root = tmpdir();
	try {
		return readdirSync(root)
			.filter((name) => name.startsWith("pi-subagents-"))
			.map((name) => join(root, name, RUNS_DIR_NAME));
	} catch {
		return [];
	}
}

function readNewLines(follower: Follower): string[] {
	const path = follower.path;
	if (!path) return [];
	let size: number;
	try {
		size = statSync(path).size;
	} catch {
		return [];
	}
	if (size < follower.offset) {
		follower.offset = 0;
		follower.rest = Buffer.alloc(0);
	}
	if (size <= follower.offset) return [];
	const length = Math.min(size - follower.offset, MAX_READ_BYTES);
	const chunk = Buffer.alloc(length);
	const fd = openSync(path, "r");
	let bytesRead: number;
	try {
		bytesRead = readSync(fd, chunk, 0, length, follower.offset);
	} finally {
		closeSync(fd);
	}
	follower.offset += bytesRead;
	const data = Buffer.concat([follower.rest, chunk.subarray(0, bytesRead)]);
	const end = data.lastIndexOf(0x0a);
	if (end < 0) {
		follower.rest = data;
		return [];
	}
	follower.rest = data.subarray(end + 1);
	return data.subarray(0, end).toString("utf8").split("\n");
}

function parseLine(line: string): Record<string, unknown> | undefined {
	if (!line.trim()) return undefined;
	try {
		const parsed: unknown = JSON.parse(line);
		return typeof parsed === "object" && parsed !== null
			? (parsed as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

function isFileChangeEvent(event: Record<string, unknown>): boolean {
	if (
		event.type !== "tool_execution_start" &&
		event.type !== "tool_execution_end"
	) {
		return false;
	}
	return (
		typeof event.toolName === "string" &&
		isDiffTool(event.toolName) &&
		typeof event.toolCallId === "string"
	);
}

function fileChangeUpdates(
	parentSessionId: string,
	follower: Follower,
	event: Record<string, unknown>,
	childSessions: boolean,
): acp.SessionNotification[] {
	const sessionId = childSessions
		? childSessionId(follower.runId)
		: parentSessionId;
	const updates = piEventToAcpUpdates(
		sessionId,
		event as unknown as AgentSessionEvent,
		follower.cwd,
	);
	return updates.map((notification) => {
		const update = { ...notification.update } as Record<string, unknown>;
		if (!childSessions) {
			update.toolCallId = `${childSessionId(follower.runId)}-${update.toolCallId}`;
			if (typeof update.title === "string") {
				update.title = `${follower.label}: ${update.title}`;
			}
		}
		if (event.toolName === "write" && Array.isArray(update.content)) {
			update.content =
				event.committedText === undefined
					? undefined
					: update.content.map((content: acp.ToolCallContent) =>
							withOldText(content, event.committedText as string | null),
						);
		}
		return { ...notification, update } as acp.SessionNotification;
	});
}

function withOldText(
	content: acp.ToolCallContent,
	oldText: string | null,
): acp.ToolCallContent {
	if (content.type !== "diff") return content;
	return { ...content, oldText };
}

export function committedText(path: string): string | null {
	try {
		return execFileSync(
			"git",
			["-C", dirname(path), "show", `HEAD:./${basename(path)}`],
			{
				encoding: "utf8",
				timeout: 2000,
				maxBuffer: 4_000_000,
				stdio: ["ignore", "pipe", "ignore"],
			},
		);
	} catch {
		return null;
	}
}

function asRecord(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null
		? (value as Record<string, unknown>)
		: {};
}

function childSessionId(runId: string): string {
	return `pi-subagent-${runId}`;
}
