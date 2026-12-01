import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import { describe, expect, it } from "vitest";
import { SubagentFileChanges } from "../src/acp/subagent-file-changes.js";

function setup(options: { live?: boolean; child?: boolean } = {}) {
	const root = mkdtempSync(join(tmpdir(), "pi-xcode-runs-"));
	const work = mkdtempSync(join(tmpdir(), "pi-xcode-work-"));
	const sent: acp.SessionNotification[] = [];
	const state = { live: options.live ?? true };
	const changes = new SubagentFileChanges({
		isLive: () => state.live,
		useChildSessions: () => options.child ?? false,
		send: (notification) => sent.push(notification),
		runsDirs: () => [root],
		pollMs: 60_000,
	});
	const events = (runId: string, lines: unknown[]) => {
		mkdirSync(join(root, runId), { recursive: true });
		appendFileSync(
			join(root, runId, "events.jsonl"),
			lines.map((line) => `${JSON.stringify(line)}\n`).join(""),
		);
	};
	return { changes, sent, state, events, work, root };
}

const editStart = (path: string) => ({
	type: "tool_execution_start",
	toolCallId: "call-1",
	toolName: "edit",
	args: { path, edits: [{ oldText: "a", newText: "b" }] },
});
const editEnd = {
	type: "tool_execution_end",
	toolCallId: "call-1",
	toolName: "edit",
	result: { content: [{ type: "text", text: "ok" }] },
	isError: false,
};

describe("subagent file changes", () => {
	it("sends a subagent's edits as diff cards in the parent session", () => {
		const { changes, sent, events, work } = setup();
		events("run-1", [
			{ type: "subagent.run.started", cwd: work },
			{ type: "tool_execution_start", toolCallId: "r", toolName: "read", args: {} },
			editStart("A.swift"),
			editEnd,
		]);
		changes.sync("s1", "/elsewhere", [{ id: "run-1", label: "worker", outcome: "running" as const }]);

		expect(sent).toHaveLength(2);
		expect(sent[0]).toMatchObject({
			sessionId: "s1",
			update: {
				sessionUpdate: "tool_call",
				toolCallId: "pi-subagent-run-1-call-1",
				title: `worker: Edit A.swift`,
				content: [
					{ type: "diff", path: join(work, "A.swift"), oldText: "a", newText: "b" },
				],
			},
		});
		expect(sent[1]?.update).toMatchObject({
			sessionUpdate: "tool_call_update",
			toolCallId: "pi-subagent-run-1-call-1",
			status: "completed",
		});
		changes.dispose();
	});

	it("waits for an open turn, then catches up", () => {
		const { changes, sent, state, events, work } = setup({ live: false });
		events("run-1", [editStart(join(work, "A.swift"))]);
		changes.sync("s1", work, [{ id: "run-1", label: "worker", outcome: "running" as const }]);
		expect(sent).toHaveLength(0);

		state.live = true;
		changes.drain("s1");
		expect(sent).toHaveLength(1);
		events("run-1", [editEnd]);
		changes.drain("s1");
		expect(sent).toHaveLength(2);
		changes.dispose();
	});

	it("keeps partial lines until they are complete", () => {
		const { changes, sent, events, work, root } = setup();
		events("run-1", []);
		const line = JSON.stringify(editStart(join(work, "A.swift")));
		const path = join(root, "run-1", "events.jsonl");
		changes.sync("s1", work, [{ id: "run-1", label: "worker", outcome: "running" as const }]);
		appendFileSync(path, line.slice(0, 20));
		changes.drain("s1");
		expect(sent).toHaveLength(0);
		appendFileSync(path, `${line.slice(20)}\n`);
		changes.drain("s1");
		expect(sent).toHaveLength(1);
		changes.dispose();
	});

	it("shows a write to an untracked file as new", () => {
		const { changes, sent, events, work } = setup();
		const path = join(work, "New.swift");
		writeFileSync(path, "after");
		events("run-1", [
			{
				type: "tool_execution_start",
				toolCallId: "call-1",
				toolName: "write",
				args: { path, content: "after" },
			},
		]);
		changes.sync("s1", work, [{ id: "run-1", label: "worker", outcome: "running" as const }]);
		expect(sent[0]?.update).toMatchObject({
			content: [{ type: "diff", path, oldText: null, newText: "after" }],
		});
		changes.dispose();
	});

	it("diffs a write to a tracked file against the last commit", () => {
		const { changes, sent, events, work } = setup();
		const path = join(work, "Old.swift");
		writeFileSync(path, "before");
		const git = (...args: string[]) =>
			execFileSync("git", ["-C", work, ...args], { stdio: "ignore" });
		git("init", "-q");
		git("add", ".");
		git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x");
		writeFileSync(path, "after");
		events("run-1", [
			{
				type: "tool_execution_start",
				toolCallId: "call-1",
				toolName: "write",
				args: { path, content: "after" },
			},
		]);
		changes.sync("s1", work, [{ id: "run-1", label: "worker", outcome: "running" as const }]);
		expect(sent[0]?.update).toMatchObject({
			content: [{ type: "diff", oldText: "before", newText: "after" }],
		});
		changes.dispose();
	});

	it("uses child sessions when the client supports subagents", () => {
		const { changes, sent, events, work } = setup({ live: false, child: true });
		events("run-1", [editStart(join(work, "A.swift")), editEnd]);
		changes.sync("s1", work, [{ id: "run-1", label: "worker", outcome: "running" as const }]);
		changes.sync("s1", work, []);

		expect(sent.map((n) => [n.sessionId, n.update.sessionUpdate])).toEqual([
			["s1", "subagent_update"],
			["pi-subagent-run-1", "tool_call"],
			["pi-subagent-run-1", "tool_call_update"],
			["s1", "subagent_update"],
		]);
		expect(sent[0]?.update).toMatchObject({
			sessionId: "pi-subagent-run-1",
			title: "worker",
			state: { state: "running" },
		});
		expect(sent[1]?.update).toMatchObject({ toolCallId: "call-1" });
		expect(sent[3]?.update).toMatchObject({
			state: { state: "idle", stopReason: "end_turn" },
		});
		changes.dispose();
	});
	it("survives a log that is deleted between reads", () => {
		const { changes, sent, events, work, root } = setup();
		events("run-1", [editStart(join(work, "A.swift"))]);
		changes.sync("s1", work, [{ id: "run-1", label: "worker", outcome: "running" }]);
		rmSync(join(root, "run-1"), { recursive: true });
		expect(() => changes.drain("s1")).not.toThrow();
		expect(sent).toHaveLength(1);
		changes.dispose();
	});

	it("does not resend cards when a run disappears and comes back", () => {
		const { changes, sent, events, work } = setup();
		const run = { id: "run-1", label: "worker", outcome: "running" as const };
		events("run-1", [editStart(join(work, "A.swift")), editEnd]);
		changes.sync("s1", work, [run]);
		changes.sync("s1", work, []);
		changes.sync("s1", work, [run]);
		expect(sent).toHaveLength(2);
		changes.dispose();
	});

	it("ignores run ids that could escape the runs folder", () => {
		const { changes, sent, work } = setup();
		changes.sync("s1", work, [{ id: "../x", label: "worker", outcome: "running" }]);
		expect(sent).toHaveLength(0);
		changes.dispose();
	});

	it("reports a failed run as idle with an error", () => {
		const { changes, sent, events, work } = setup({ child: true });
		events("run-1", [editStart(join(work, "A.swift"))]);
		changes.sync("s1", work, [{ id: "run-1", label: "worker", outcome: "running" }]);
		changes.sync("s1", work, [{ id: "run-1", label: "worker", outcome: "failed" }]);
		expect(sent.at(-1)?.update).toMatchObject({
			sessionUpdate: "subagent_update",
			state: { state: "idle", stopReason: "error" },
		});
		changes.dispose();
	});
});
