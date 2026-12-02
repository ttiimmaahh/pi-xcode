import { describe, expect, it } from "vitest";
import {
	replayNotifications,
	stripXcodeContext,
} from "../src/acp/session-replay.js";

describe("stripXcodeContext", () => {
	it("keeps only the user's words after Xcode's context block", () => {
		const text =
			"Project structure (these are paths)\nA.swift\n\nThe user has no file currently open.\n\n\nWhat's left?";
		expect(stripXcodeContext(text)).toBe("What's left?");
	});

	it("keeps attached files and the user's own blank lines", () => {
		const text =
			"<system-reminder>## Xcode\n\n\n## Docs\n</system-reminder>\n\nProject structure (paths):\nA.swift\n\nThe user has no file currently open.\n\nOther agents are currently working:\n- Tones\n\n\n\nReferenced resource: notes\n@/tmp/notes\n\nRead this\n\n\nthen fix it";
		expect(stripXcodeContext(text)).toBe(
			"Referenced resource: notes\n@/tmp/notes\n\nRead this\n\n\nthen fix it",
		);
	});

	it("leaves plain prompts alone", () => {
		expect(stripXcodeContext("hello\n\n\nthere")).toBe("hello\n\n\nthere");
	});
});

describe("replayNotifications", () => {
	it("turns saved messages into session updates in order", () => {
		const entries = [
			{ type: "model_change" },
			{
				type: "message",
				message: { role: "user", content: "Fix it", timestamp: 1 },
			},
			{
				type: "message",
				message: {
					role: "assistant",
					timestamp: 2,
					content: [
						{ type: "thinking", thinking: "Look first" },
						{ type: "text", text: "On it." },
						{
							type: "toolCall",
							id: "t1",
							name: "bash",
							arguments: { command: "ls" },
						},
					],
				},
			},
			{
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: "t1",
					toolName: "bash",
					content: [{ type: "text", text: "a.swift" }],
					isError: false,
				},
			},
			{ type: "message", message: { role: "system", content: "hidden" } },
		];

		const updates = replayNotifications("s1", entries, "/tmp").map(
			(n) => n.update,
		);

		expect(updates.map((u) => u.sessionUpdate)).toEqual([
			"user_message_chunk",
			"agent_thought_chunk",
			"agent_message_chunk",
			"tool_call",
			"tool_call_update",
		]);
		expect(updates[0]).toMatchObject({
			messageId: "user-1",
			content: { type: "text", text: "Fix it" },
		});
		expect(updates[3]).toMatchObject({
			toolCallId: "t1",
			title: "Run: ls",
			kind: "execute",
		});
		expect(updates[4]).toMatchObject({
			toolCallId: "t1",
			status: "completed",
			content: [{ type: "content", content: { type: "text", text: "a.swift" } }],
		});
	});

	it("fails tool calls that never got a result and drops replayed diffs", () => {
		const entries = [
			{
				type: "message",
				message: {
					role: "assistant",
					timestamp: 3,
					content: [
						{
							type: "toolCall",
							id: "t2",
							name: "edit",
							arguments: {
								path: "a.swift",
								edits: [{ oldText: "a", newText: "b" }],
							},
						},
					],
				},
			},
		];

		const updates = replayNotifications("s1", entries, "/tmp").map(
			(n) => n.update,
		);

		expect(updates).toHaveLength(2);
		expect(updates[0]).toMatchObject({ sessionUpdate: "tool_call", content: undefined });
		expect(updates[1]).toEqual({
			sessionUpdate: "tool_call_update",
			toolCallId: "t2",
			status: "failed",
		});
	});
});
