import { describe, expect, it, vi } from "vitest";
import {
	formatSubagentRun,
	parseSubagentSnapshot,
	SUBAGENT_WIDGET_KEY,
	SubagentProgressTracker,
	toolStatusFor,
} from "../src/acp/subagent-progress.js";
import type { SubagentRunNode, SubagentSnapshot } from "../src/acp/subagent-progress.js";

const childRun: SubagentRunNode = {
	id: "run-2",
	kind: "agent",
	label: "Write tests",
	state: "queued",
};

const run: SubagentRunNode = {
	id: "run-1",
	kind: "workflow",
	label: "Refactor parser",
	state: "running",
	agent: "worker",
	model: "claude-opus-5-5",
	thinking: "high",
	startedAt: 1,
	activity: { state: "tool", currentTool: "Edit", turnCount: 3, toolCount: 7 },
	progressText: "editing src/parser.ts",
	children: [childRun],
};

const runText = [
	"Refactor parser - running · worker · claude-opus-5-5 · now: Edit · 3 turns · 7 tools",
	"  editing src/parser.ts",
	"  Write tests - queued",
].join("\n");

const completedRunText = [
	"Refactor parser - completed · worker · claude-opus-5-5 · now: Edit · 3 turns · 7 tools",
	"  editing src/parser.ts",
	"  Write tests - queued",
].join("\n");

const progressTitle = "Refactor parser · running · now: Edit · 3 turns · 7 tools";

const completedTitle = "Refactor parser · completed · 3 turns · 7 tools";

function snapshot(runs: SubagentRunNode[]): SubagentSnapshot {
	return { kind: "subagent-progress", version: 1, runs };
}

function widgetContent(value: unknown): string[] {
	return [`PI_SUBAGENT_ASYNC_JSON:${JSON.stringify(value)}`];
}

function toolCallContent(text: string) {
	return [{ type: "content", content: { type: "text", text } }];
}

function toolCall(toolCallId: string, title: string, text: string) {
	return {
		sessionUpdate: "tool_call",
		toolCallId,
		title,
		kind: "other",
		status: "in_progress",
		content: toolCallContent(text),
	};
}

function cardUpdate(
	toolCallId: string,
	title: string,
	status: string,
	text: string,
) {
	return {
		sessionUpdate: "tool_call_update",
		toolCallId,
		title,
		status,
		content: toolCallContent(text),
	};
}

function closedCard(toolCallId: string, title?: string) {
	return {
		sessionUpdate: "tool_call_update",
		toolCallId,
		...(title === undefined ? {} : { title }),
		status: "completed",
	};
}

describe("subagent snapshot parsing", () => {
	it("uses the subagent widget key", () => {
		expect(SUBAGENT_WIDGET_KEY).toBe("subagent-async");
	});

	it("rejects content without the snapshot prefix", () => {
		expect(parseSubagentSnapshot(undefined)).toBeUndefined();
		expect(parseSubagentSnapshot("PI_SUBAGENT_ASYNC_JSON:{}")).toBeUndefined();
		expect(parseSubagentSnapshot(["progress text"])).toBeUndefined();
		expect(parseSubagentSnapshot([`SUBAGENT:${JSON.stringify(snapshot([]))}`])).toBeUndefined();
		expect(parseSubagentSnapshot(snapshot([]))).toBeUndefined();
	});

	it("rejects payloads that are not JSON or have no runs", () => {
		expect(parseSubagentSnapshot(["PI_SUBAGENT_ASYNC_JSON:{oops"])).toBeUndefined();
		expect(
			parseSubagentSnapshot(["PI_SUBAGENT_ASYNC_JSON:{\"kind\":\"run\"}"]),
		).toBeUndefined();
		expect(
			parseSubagentSnapshot(["PI_SUBAGENT_ASYNC_JSON:{\"runs\":\"nope\"}"]),
		).toBeUndefined();
	});

	it("accepts a snapshot payload", () => {
		expect(parseSubagentSnapshot(widgetContent(snapshot([run])))).toEqual(
			snapshot([run]),
		);
	});
});

describe("subagent run status", () => {
	it("maps finished states to completed tool calls", () => {
		for (const state of ["complete", "completed", "done", "succeeded"]) {
			expect(toolStatusFor(state)).toBe("completed");
		}
	});

	it("maps stopped states to failed tool calls", () => {
		for (const state of [
			"failed",
			"error",
			"cancelled",
			"canceled",
			"stopped",
			"rejected",
			"partial",
		]) {
			expect(toolStatusFor(state)).toBe("failed");
		}
	});

	it("maps pi-subagents partial and rejected states to failed", () => {
		expect(toolStatusFor("rejected")).toBe("failed");
		expect(toolStatusFor("partial")).toBe("failed");
		expect(toolStatusFor(" Partial ")).toBe("failed");
	});

	it("keeps unknown states in progress", () => {
		for (const state of ["queued", "running", "paused", "waiting on review", ""]) {
			expect(toolStatusFor(state)).toBe("in_progress");
		}
	});
});

describe("subagent run formatting", () => {
	it("lists run details, progress text, and indented children", () => {
		expect(formatSubagentRun(run)).toBe(runText);
	});

	it("omits details the snapshot does not carry", () => {
		expect(
			formatSubagentRun({ id: "run-3", kind: "agent", label: "Solo", state: "queued" }),
		).toBe("Solo - queued");
	});
});

describe("subagent progress tracker", () => {
	it("records progress without rendering while the session is not live", () => {
		const tracker = new SubagentProgressTracker();
		expect(tracker.update("session-1", snapshot([run]), false)).toEqual([]);
		expect(tracker.hasRunning("session-1")).toBe(true);
	});

	it("renders stored progress once the session becomes live", () => {
		const tracker = new SubagentProgressTracker();
		tracker.update("session-1", snapshot([run]), false);
		expect(tracker.resume("session-1")).toEqual([
			{
				sessionId: "session-1",
				update: toolCall("pi-subagent-run-1-0", progressTitle, runText),
			},
		]);
		expect(tracker.resume("session-1")).toEqual([]);
	});

	it("opens an in-progress card with live progress on first sighting", () => {
		const tracker = new SubagentProgressTracker();
		expect(tracker.update("session-1", snapshot([run]), true)).toEqual([
			{
				sessionId: "session-1",
				update: toolCall("pi-subagent-run-1-0", progressTitle, runText),
			},
		]);
		expect(tracker.hasRunning("session-1")).toBe(true);
	});

	it("stays quiet when nothing changed", () => {
		const tracker = new SubagentProgressTracker();
		tracker.update("session-1", snapshot([run]), true);
		expect(tracker.update("session-1", snapshot([run]), true)).toEqual([]);
	});

	it("updates the card when run progress changes", () => {
		const tracker = new SubagentProgressTracker();
		tracker.update("session-1", snapshot([run]), true);
		const busier: SubagentRunNode = {
			...run,
			activity: {
				state: "tool",
				currentTool: "Bash",
				turnCount: 6,
				toolCount: 14,
			},
		};
		expect(tracker.update("session-1", snapshot([busier]), true)).toEqual([
			{
				sessionId: "session-1",
				update: cardUpdate(
					"pi-subagent-run-1-0",
					"Refactor parser · running · now: Bash · 6 turns · 14 tools",
					"in_progress",
					[
						"Refactor parser - running · worker · claude-opus-5-5 · now: Bash · 6 turns · 14 tools",
						"  editing src/parser.ts",
						"  Write tests - queued",
					].join("\n"),
				),
			},
		]);
	});

	it("marks the card completed when the run finishes", () => {
		const tracker = new SubagentProgressTracker();
		tracker.update("session-1", snapshot([run]), true);
		expect(
			tracker.update("session-1", snapshot([{ ...run, state: "completed" }]), true),
		).toEqual([
			{
				sessionId: "session-1",
				update: cardUpdate(
					"pi-subagent-run-1-0",
					completedTitle,
					"completed",
					completedRunText,
				),
			},
		]);
		expect(tracker.hasRunning("session-1")).toBe(false);
	});

	it("maps a rejected run to a failed card", () => {
		const tracker = new SubagentProgressTracker();
		tracker.update("session-1", snapshot([run]), true);
		expect(
			tracker.update("session-1", snapshot([{ ...run, state: "rejected" }]), true),
		).toEqual([
			{
				sessionId: "session-1",
				update: cardUpdate(
					"pi-subagent-run-1-0",
					"Refactor parser · rejected · 3 turns · 7 tools",
					"failed",
					completedRunText.replace("completed", "rejected"),
				),
			},
		]);
		expect(tracker.hasRunning("session-1")).toBe(false);
	});

	it("closes the card when a running run disappears", () => {
		const tracker = new SubagentProgressTracker();
		tracker.update("session-1", snapshot([run]), true);
		expect(tracker.update("session-1", undefined, true)).toEqual([
			{
				sessionId: "session-1",
				update: closedCard("pi-subagent-run-1-0"),
			},
		]);
		expect(tracker.hasRunning("session-1")).toBe(false);
		expect(tracker.update("session-1", undefined, true)).toEqual([]);
	});

	it("leaves finished runs alone when they disappear", () => {
		const tracker = new SubagentProgressTracker();
		tracker.update("session-1", snapshot([{ ...run, state: "completed" }]), true);
		expect(tracker.update("session-1", snapshot([]), true)).toEqual([]);
		expect(tracker.hasRunning("session-1")).toBe(false);
	});

	it("does not hold the turn for paused or detached runs", () => {
		const tracker = new SubagentProgressTracker();
		tracker.update("session-1", snapshot([{ ...run, state: "paused" }]), true);
		expect(tracker.hasRunning("session-1")).toBe(false);
		tracker.update("session-1", snapshot([{ ...run, state: "detached" }]), true);
		expect(tracker.hasRunning("session-1")).toBe(false);
		tracker.update("session-1", snapshot([{ ...run, state: "queued" }]), true);
		expect(tracker.hasRunning("session-1")).toBe(true);
		tracker.update("session-1", snapshot([{ ...run, state: "In-Progress" }]), true);
		expect(tracker.hasRunning("session-1")).toBe(true);
	});

	it("only counts real changes as progress", () => {
		vi.useFakeTimers();
		try {
			const tracker = new SubagentProgressTracker();
			expect(tracker.msSinceProgress("session-1")).toBe(
				Number.POSITIVE_INFINITY,
			);
			tracker.update("session-1", snapshot([run]), true);
			expect(tracker.msSinceProgress("session-1")).toBe(0);
			vi.advanceTimersByTime(5000);
			tracker.update("session-1", snapshot([run]), true);
			expect(tracker.msSinceProgress("session-1")).toBe(5000);
			const busier = { ...run, activity: { ...run.activity, toolCount: 8 } };
			tracker.update("session-1", snapshot([busier]), true);
			expect(tracker.msSinceProgress("session-1")).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("hands running cards off at pause and reopens them on resume", () => {
		const tracker = new SubagentProgressTracker();
		tracker.update("session-1", snapshot([run]), true);
		expect(tracker.pause("session-1")).toEqual([
			{
				sessionId: "session-1",
				update: closedCard(
					"pi-subagent-run-1-0",
					"Refactor parser (running in background)",
				),
			},
		]);
		expect(tracker.hasRunning("session-1")).toBe(true);
		expect(tracker.resume("session-1")).toEqual([
			{
				sessionId: "session-1",
				update: toolCall("pi-subagent-run-1-1", progressTitle, runText),
			},
		]);
		expect(tracker.resume("session-1")).toEqual([]);
	});

	it("keeps finished cards quiet at pause", () => {
		const tracker = new SubagentProgressTracker();
		tracker.update("session-1", snapshot([{ ...run, state: "completed" }]), true);
		expect(tracker.pause("session-1")).toEqual([]);
		expect(tracker.resume("session-1")).toEqual([]);
	});

	it("sums child progress into the title", () => {
		const tracker = new SubagentProgressTracker();
		const parent: SubagentRunNode = {
			id: "run-3",
			kind: "workflow",
			label: "Ship docs",
			state: "running",
			children: [
				{
					id: "run-4",
					kind: "agent",
					label: "Draft",
					state: "completed",
					activity: { currentTool: "Read" },
				},
				{
					id: "run-5",
					kind: "agent",
					label: "Polish",
					state: "running",
					activity: { currentTool: "Bash" },
				},
			],
		};
		expect(
			tracker.update("session-1", snapshot([parent]), true)[0]?.update,
		).toMatchObject({
			sessionUpdate: "tool_call",
			toolCallId: "pi-subagent-run-3-0",
			title: "Ship docs · running · 1/2 done · now: Bash",
		});
	});

	it("titles a run with the label it was launched with", () => {
		const tracker = new SubagentProgressTracker();
		tracker.noteLaunch("session-1", "call-1", { label: "Review Core DSP" });
		tracker.noteLaunchResult("session-1", "call-1", {
			content: [{ type: "text", text: "Async workflow [e22963ce-b489-4d3c-8ea1-b5370bc3a9a3]" }],
		});
		tracker.noteLaunch("session-1", "call-2", { label: "Check UI" });
		tracker.noteLaunchResult("session-1", "call-2", {
			details: { asyncId: "run-9" },
		});
		const workflow: SubagentRunNode = {
			id: "e22963ce-b489-4d3c-8ea1-b5370bc3a9a3",
			kind: "workflow",
			label: "reviewer, reviewer",
			state: "running",
			children: [
				{ id: "t1", kind: "step", label: "task-1", state: "running", activity: { turnCount: 12, toolCount: 22 } },
				{ id: "t2", kind: "step", label: "task-2", state: "running", activity: { turnCount: 13, toolCount: 24 } },
			],
		};
		const single: SubagentRunNode = { id: "run-9", kind: "subagent", label: "reviewer", state: "queued" };
		const titles = tracker
			.update("session-1", snapshot([workflow, single]), true)
			.map((n) => (n.update as { title?: string }).title);
		expect(titles).toEqual([
			"Review Core DSP · running · 0/2 done · 25 turns · 46 tools",
			"Check UI · queued",
		]);
	});

	it("names repeated agents by count when there is no launch label", () => {
		const tracker = new SubagentProgressTracker();
		const workflow: SubagentRunNode = { id: "w1", kind: "workflow", label: "reviewer, reviewer", state: "running" };
		expect(
			tracker.update("session-1", snapshot([workflow]), true)[0]?.update,
		).toMatchObject({ title: "2 reviewers · running" });
	});

	it("collapses whitespace and truncates long titles to one line", () => {
		const tracker = new SubagentProgressTracker();
		const filler = "x".repeat(140);
		const noisy: SubagentRunNode = {
			id: "run-6",
			kind: "agent",
			label: `Refactor   the\nparser ${filler}`,
			state: "running",
		};
		const title = `Refactor the parser ${filler}`;
		expect(tracker.update("session-1", snapshot([noisy]), true)).toEqual([
			{
				sessionId: "session-1",
				update: toolCall(
					"pi-subagent-run-6-0",
					`${title.slice(0, 117)}...`,
					`Refactor   the\nparser ${filler} - running`,
				),
			},
		]);
		expect(tracker.update("session-1", snapshot([noisy]), true)).toEqual([]);
	});

	it("keeps sessions separate and forgets cleared sessions", () => {
		const tracker = new SubagentProgressTracker();
		tracker.update("session-1", snapshot([run]), true);
		expect(tracker.update("session-2", snapshot([run]), true)).toHaveLength(1);
		expect(tracker.hasRunning("session-3")).toBe(false);
		tracker.clear("session-1");
		expect(tracker.hasRunning("session-1")).toBe(false);
		expect(
			tracker.update("session-1", snapshot([run]), true)[0]?.update,
		).toMatchObject({
			sessionUpdate: "tool_call",
			toolCallId: "pi-subagent-run-1-0",
		});
	});
});
