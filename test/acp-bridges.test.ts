import * as acp from "@agentclientprotocol/sdk";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AcpClient } from "../src/acp/client.js";
import { createAskUserQuestionTool } from "../src/acp/ask-user-question-tool.js";
import { createEnterPlanModeTool } from "../src/acp/enter-plan-mode-tool.js";
import {
	createExitPlanModeTool,
	createExitPlanModeToolCall,
} from "../src/acp/exit-plan-mode-tool.js";
import { createTodoWriteTool } from "../src/acp/todo-write-tool.js";
import { createWebSearchTool } from "../src/acp/web-search-tool.js";
import {
	applyAskUserQuestionResponse,
	askUserQuestionsToElicitationRequest,
	extractAskUserQuestions,
	formatAskUserQuestionAnswers,
} from "../src/acp/ask-user-question.js";
import { toolDiffContent } from "../src/acp/diff-artifacts.js";
import { describeResourceLink } from "../src/acp/inline-context.js";
import {
	planEntriesFromToolInput,
	todoItemsFromToolResult,
} from "../src/acp/plan-progress.js";
import { piEventToAcpUpdates } from "../src/translators/pi-to-acp.js";

describe("AskUserQuestion ACP elicitation bridge", () => {
	it("uses the snake_case Pi tool name by default", async () => {
		const connection: AcpClient = {
			createElicitation: async () => ({
				action: "accept",
				content: { question_0: "Concise" },
			}),
			requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
			sessionUpdate: async () => {},
		};
		const tool = createAskUserQuestionTool({
			getSessionId: () => "session-1",
			getConnection: () => connection,
		});
		expect(tool.name).toBe("ask_user_question");
		const result = await tool.execute(
			"tool-1",
			{
				questions: [
					{
						question: "Style?",
						options: [{ label: "Concise" }, { label: "Detailed" }],
					},
				],
			},
			undefined,
			undefined,
			{} as never,
		);
		expect(result.details?.answers).toEqual({ "Style?": "Concise" });
	});

	it("falls back to manual chat instructions when elicitation is unavailable", async () => {
		const connection: AcpClient = {
			createElicitation: async () => {
				throw new Error("Method not supported by client: elicitation/create");
			},
			requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
			sessionUpdate: async () => {},
		};
		const tool = createAskUserQuestionTool({
			getSessionId: () => "session-1",
			getConnection: () => connection,
		});
		const result = await tool.execute(
			"tool-1",
			{
				questions: [
					{
						question: "Style?",
						options: [
							{ label: "Concise", description: "Short" },
							{ label: "Detailed", description: "More context" },
						],
					},
				],
			},
			undefined,
			undefined,
			{} as never,
		);
		expect(result.details?.answers["Manual response needed"]).toContain(
			"Rich Q&A UI is not available",
		);
		expect(
			result.content[0]?.type === "text" ? result.content[0].text : "",
		).toContain("Style?");
	});

	it("falls back to manual chat instructions when the client rejects the elicitation method", async () => {
		const connection: AcpClient = {
			createElicitation: async () => {
				throw acp.RequestError.methodNotFound("elicitation/create");
			},
			requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
			sessionUpdate: async () => {},
		};
		const tool = createAskUserQuestionTool({
			getSessionId: () => "session-1",
			getConnection: () => connection,
		});
		const result = await tool.execute(
			"tool-1",
			{
				questions: [
					{
						question: "Style?",
						options: [
							{ label: "Concise", description: "Short" },
							{ label: "Detailed", description: "More context" },
						],
					},
				],
			},
			undefined,
			undefined,
			{} as never,
		);
		expect(result.details?.answers["Manual response needed"]).toContain(
			"Rich Q&A UI is not available",
		);
		expect(
			result.content[0]?.type === "text" ? result.content[0].text : "",
		).toContain("Style?");
	});

	it("converts structured questions to an ACP form and folds accepted answers back", () => {
		const questions = extractAskUserQuestions({
			questions: [
				{
					question: "Which implementation should we use?",
					header: "Approach",
					options: [
						{ label: "Simple", description: "Lowest risk" },
						{ label: "Advanced", description: "More complete" },
					],
				},
			],
		});

		const request = askUserQuestionsToElicitationRequest(
			questions,
			"session-1",
			"tool-1",
		);
		expect(request).toMatchObject({
			mode: "form",
			sessionId: "session-1",
			toolCallId: "tool-1",
			message: "Which implementation should we use?",
		});
		if (request.mode !== "form") throw new Error("Expected form elicitation");
		const schema = request.requestedSchema as {
			properties?: Record<string, unknown>;
		};
		expect(Object.keys(schema.properties ?? {})).toEqual(["question_0"]);
		expect(schema.properties?.question_0).toMatchObject({
			type: "string",
			title: "Approach",
			oneOf: [
				{ const: "Simple", title: "Simple — Lowest risk" },
				{ const: "Advanced", title: "Advanced — More complete" },
			],
		});

		const result = applyAskUserQuestionResponse(
			{ action: "accept", content: { question_0: "Advanced" } },
			questions,
		);
		expect(result).toEqual({
			cancelled: false,
			answers: { "Which implementation should we use?": "Advanced" },
		});
		expect(formatAskUserQuestionAnswers(result.answers)).toContain(
			"Answer: Advanced",
		);
	});

	it("uses typed text when a single select answer matches no option", () => {
		const questions = extractAskUserQuestions({
			questions: [
				{
					question: "Which rollout plan?",
					options: [{ label: "Flag" }, { label: "Direct" }],
				},
			],
		});

		const result = applyAskUserQuestionResponse(
			{
				action: "accept",
				content: { question_0: "  Ship behind a flag tonight  " },
			},
			questions,
		);
		expect(result).toEqual({
			cancelled: false,
			answers: { "Which rollout plan?": "Ship behind a flag tonight" },
		});
	});

	it("keeps typed values when a multi select answer mixes options and text", () => {
		const questions = extractAskUserQuestions({
			questions: [
				{
					question: "What should the change include?",
					multiSelect: true,
					options: [{ label: "Tests" }, { label: "Docs" }],
				},
				{
					question: "Which reviewer?",
					multiSelect: true,
					options: [{ label: "Alice" }, { label: "Bob" }],
				},
			],
		});

		const result = applyAskUserQuestionResponse(
			{
				action: "accept",
				content: {
					question_0: ["Tests", "  manual smoke in Xcode  ", ""],
					question_1: ["   "],
				},
			},
			questions,
		);
		expect(result).toEqual({
			cancelled: false,
			answers: {
				"What should the change include?": "Tests, manual smoke in Xcode",
			},
		});
	});

	it("keeps numeric and boolean answers from the elicitation client", () => {
		const questions = extractAskUserQuestions({
			questions: [
				{
					question: "How many retries?",
					options: [{ label: "One" }, { label: "Three" }],
				},
				{
					question: "Ship behind a flag?",
					options: [{ label: "Yes" }, { label: "No" }],
				},
				{
					question: "Which reviewer?",
					options: [{ label: "Alice" }, { label: "Bob" }],
				},
				{
					question: "Ignored when unanswered?",
					options: [{ label: "Right" }],
				},
			],
		});

		const result = applyAskUserQuestionResponse(
			{
				action: "accept",
				content: { question_0: 3, question_1: true, question_3: null },
			},
			questions,
		);
		expect(result).toEqual({
			cancelled: false,
			answers: {
				"How many retries?": "3",
				"Ship behind a flag?": "true",
			},
		});
		expect(formatAskUserQuestionAnswers(result.answers)).toContain("Answer: 3");
	});
});

describe("EnterPlanMode ACP bridge", () => {
	it("activates plan mode and returns planning instructions", async () => {
		let enteredSession: string | undefined;
		const tool = createEnterPlanModeTool({
			getSessionId: () => "session-1",
			onEnterPlanMode: (sessionId) => {
				enteredSession = sessionId;
			},
		});
		const result = await tool.execute(
			"tool-1",
			{},
			undefined,
			undefined,
			{} as never,
		);
		expect(enteredSession).toBe("session-1");
		expect(result.details).toEqual({ entered: true });
		expect(
			result.content[0]?.type === "text" ? result.content[0].text : "",
		).toContain("Plan mode is active");
	});
});

describe("ExitPlanMode ACP switch-mode bridge", () => {
	it("creates the switch_mode tool call shape Xcode expects", () => {
		expect(createExitPlanModeToolCall("tool-1", "# Plan")).toEqual({
			toolCallId: "tool-1",
			title: "Ready to code?",
			kind: "switch_mode",
			status: "pending",
			content: [{ type: "content", content: { type: "text", text: "# Plan" } }],
			rawInput: { plan: "# Plan" },
		});
	});

	it("returns implementation instructions when the user approves", async () => {
		let approvedSession: string | undefined;
		const connection: AcpClient = {
			createElicitation: async () => ({ action: "cancel" }),
			requestPermission: async () => ({
				outcome: { outcome: "selected", optionId: "default" },
			}),
			sessionUpdate: async () => {},
		};
		const tool = createExitPlanModeTool({
			getSessionId: () => "session-1",
			getConnection: () => connection,
			onApproved: (sessionId) => {
				approvedSession = sessionId;
			},
			onRejected: () => undefined,
		});
		const result = await tool.execute(
			"tool-1",
			{ plan: "# Plan" },
			undefined,
			undefined,
			{} as never,
		);
		expect(approvedSession).toBe("session-1");
		expect(result.details).toEqual({ approved: true, selectedMode: "default" });
		expect(
			result.content[0]?.type === "text" ? result.content[0].text : "",
		).toContain("implement the approved plan");
	});
});

describe("diff artifacts", () => {
	it("maps edit tool input to ACP diff content", () => {
		const content = toolDiffContent(
			"edit",
			{ path: "src/App.swift", edits: [{ oldText: "old", newText: "new" }] },
			"/work/project",
		);
		expect(content).toEqual([
			{
				type: "diff",
				path: "/work/project/src/App.swift",
				oldText: "old",
				newText: "new",
			},
		]);
	});
});

describe("TodoWrite ACP plan bridge", () => {
	it("sends ACP plan updates for Claude-compatible TodoWrite calls", async () => {
		const updates: unknown[] = [];
		const connection: AcpClient = {
			createElicitation: async () => ({ action: "cancel" }),
			requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
			sessionUpdate: async (notification) => {
				updates.push(notification);
			},
		};
		const tool = createTodoWriteTool({
			getSessionId: () => "session-1",
			getConnection: () => connection,
		});
		const result = await tool.execute(
			"tool-1",
			{ todos: [{ content: "Implement", status: "in_progress" }] },
			undefined,
			undefined,
			{} as never,
		);
		expect(result.details?.entries).toEqual([
			{ content: "Implement", priority: "medium", status: "in_progress" },
		]);
		expect(updates).toEqual([
			{
				sessionId: "session-1",
				update: {
					sessionUpdate: "plan",
					entries: [
						{ content: "Implement", priority: "medium", status: "in_progress" },
					],
				},
			},
		]);
	});
});

describe("WebSearch compatibility alias", () => {
	it("keeps Claude-style WebSearch calls from falling through as unknown tools", async () => {
		const tool = createWebSearchTool();
		expect(tool.name).toBe("WebSearch");
		const result = await tool.execute(
			"tool-1",
			{ query: "Xcode ACP agents", allowed_domains: ["developer.apple.com"] },
			undefined,
			undefined,
			{} as never,
		);
		expect(result.details).toEqual({
			query: "Xcode ACP agents",
			allowedDomains: ["developer.apple.com"],
			blockedDomains: undefined,
		});
		expect(
			result.content[0]?.type === "text" ? result.content[0].text : "",
		).toContain("native web_search tool");
	});
});

describe("plan progress", () => {
	it("maps todo-like tool input to ACP plan entries", () => {
		const entries = planEntriesFromToolInput("TodoWrite", {
			todos: [
				{ content: "Read existing code", status: "completed" },
				{
					content: "Implement change",
					status: "in_progress",
					priority: "high",
				},
			],
		});
		expect(entries).toEqual([
			{
				content: "Read existing code",
				priority: "medium",
				status: "completed",
			},
			{ content: "Implement change", priority: "high", status: "in_progress" },
		]);
	});

	it("sends the edit diff on tool start and keeps it on completion", () => {
		const args = {
			path: "src/App.swift",
			edits: [{ oldText: "old", newText: "new" }],
		};
		const [start] = piEventToAcpUpdates(
			"session-1",
			{
				type: "tool_execution_start",
				toolCallId: "tool-1",
				toolName: "edit",
				args,
			} as never,
			"/work/project",
		);
		expect(start?.update).toMatchObject({
			sessionUpdate: "tool_call",
			kind: "edit",
			content: [
				{
					type: "diff",
					path: "/work/project/src/App.swift",
					oldText: "old",
					newText: "new",
				},
			],
		});
		const [end] = piEventToAcpUpdates(
			"session-1",
			{
				type: "tool_execution_end",
				toolCallId: "tool-1",
				toolName: "edit",
				result: { content: [{ type: "text", text: "Replaced 1 block" }] },
				isError: false,
			} as never,
			"/work/project",
		);
		expect(end?.update).toMatchObject({ status: "completed" });
		expect(end?.update).not.toHaveProperty("content", expect.anything());
	});

	it("reads the current file for write diffs", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-xcode-"));
		writeFileSync(join(dir, "A.swift"), "before");
		const [start] = piEventToAcpUpdates(
			"session-1",
			{
				type: "tool_execution_start",
				toolCallId: "tool-1",
				toolName: "write",
				args: { path: "A.swift", content: "after" },
			} as never,
			dir,
		);
		expect(start?.update).toMatchObject({
			content: [{ type: "diff", oldText: "before", newText: "after" }],
		});
	});

	it("skips the write diff when the existing file cannot be read", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-xcode-"));
		writeFileSync(join(dir, "blob.bin"), "a\u0000b");
		for (const path of ["blob.bin", "."]) {
			const [start] = piEventToAcpUpdates(
				"session-1",
				{
					type: "tool_execution_start",
					toolCallId: "tool-1",
					toolName: "write",
					args: { path, content: "after" },
				} as never,
				dir,
			);
			expect(start?.update).toHaveProperty("content", undefined);
		}
	});

	it("marks a write to a missing file as new", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-xcode-"));
		const [start] = piEventToAcpUpdates(
			"session-1",
			{
				type: "tool_execution_start",
				toolCallId: "tool-1",
				toolName: "write",
				args: { path: "New.swift", content: "after" },
			} as never,
			dir,
		);
		expect(start?.update).toMatchObject({
			content: [{ type: "diff", oldText: null, newText: "after" }],
		});
	});

	it("titles Xcode MCP tool calls with their canonical name", () => {
		const namer = (name: string) =>
			name === "BuildProject" ? `mcp__xcode-tools__${name}` : undefined;
		const [start] = piEventToAcpUpdates(
			"session-1",
			{
				type: "tool_execution_start",
				toolCallId: "tool-1",
				toolName: "BuildProject",
				args: { tabIdentifier: "windowtab1" },
			} as never,
			"/work/project",
			namer,
		);
		expect(start?.update).toMatchObject({
			title: "mcp__xcode-tools__BuildProject",
			rawInput: { tabIdentifier: "windowtab1" },
		});
		const [end] = piEventToAcpUpdates(
			"session-1",
			{
				type: "tool_execution_end",
				toolCallId: "tool-1",
				toolName: "BuildProject",
				result: {
					content: [{ type: "text", text: "{}" }],
					details: { structuredContent: { buildResult: "failed" } },
				},
				isError: false,
			} as never,
			"/work/project",
			namer,
		);
		expect(end?.update).toMatchObject({
			rawOutput: { buildResult: "failed" },
		});
	});

	it("forwards thinking deltas as ACP thought chunks", () => {
		const notifications = piEventToAcpUpdates(
			"session-1",
			{
				type: "message_update",
				assistantMessageEvent: {
					type: "thinking_delta",
					contentIndex: 0,
					delta: "Checking the crossover",
					partial: { timestamp: 42 },
				},
			} as never,
			"/work/project",
		);
		expect(notifications).toEqual([
			{
				sessionId: "session-1",
				update: {
					sessionUpdate: "agent_thought_chunk",
					messageId: "assistant-42-thought",
					content: { type: "text", text: "Checking the crossover" },
				},
			},
		]);
	});

	it("emits ACP plan updates instead of generic tool calls for todo tools", () => {
		const notifications = piEventToAcpUpdates(
			"session-1",
			{
				type: "tool_execution_start",
				toolCallId: "tool-1",
				toolName: "TodoWrite",
				args: { todos: [{ content: "Step 1", status: "pending" }] },
			} as never,
			"/work/project",
		);
		expect(notifications).toEqual([
			{
				sessionId: "session-1",
				update: {
					sessionUpdate: "plan",
					entries: [
						{ content: "Step 1", priority: "medium", status: "pending" },
					],
				},
			},
		]);
	});

	it("ignores the todo tool on the input path so results own the plan", () => {
		expect(
			planEntriesFromToolInput("todo", {
				tasks: [{ subject: "Step 1", status: "pending" }],
			}),
		).toBeUndefined();
		const notifications = piEventToAcpUpdates(
			"session-1",
			{
				type: "tool_execution_start",
				toolCallId: "tool-1",
				toolName: "todo",
				args: { action: "list" },
			} as never,
			"/work/project",
		);
		expect(notifications).toEqual([]);
	});
});

describe("todo tool bridge", () => {
	const todoResult = {
		content: [{ type: "text", text: "Updated 3 tasks" }],
		details: {
			action: "update",
			tasks: [
				{
					id: "1",
					subject: "Read the failing tests",
					status: "completed",
					activeForm: "Reading the failing tests",
				},
				{ id: "2", subject: "Fix the flaky assertion", status: "in_progress" },
				{ id: "3", subject: "Drop the parser rewrite", status: "deleted" },
				{
					id: "4",
					description: "Run npm run check",
					status: "blocked",
					activeForm: "   ",
				},
				{ id: "5", activeForm: "Nothing to show", status: "pending" },
			],
			nextId: 6,
		},
	};
	const items = [
		{
			content: "Read the failing tests",
			status: "completed",
			activeForm: "Reading the failing tests",
		},
		{
			content: "Fix the flaky assertion",
			status: "in_progress",
			activeForm: "Fix the flaky assertion",
		},
		{
			content: "Run npm run check",
			status: "pending",
			activeForm: "Run npm run check",
		},
	];

	function todoEnd(result: unknown, isError = false) {
		return piEventToAcpUpdates(
			"session-1",
			{
				type: "tool_execution_end",
				toolCallId: "tool-9",
				toolName: "todo",
				isError,
				result,
			} as never,
			"/work/project",
		);
	}

	it("maps todo results to TodoWrite items", () => {
		expect(todoItemsFromToolResult(todoResult)).toEqual(items);
	});

	it("returns no items for results without a usable task list", () => {
		expect(todoItemsFromToolResult(undefined)).toBeUndefined();
		expect(todoItemsFromToolResult({ details: {} })).toBeUndefined();
		expect(
			todoItemsFromToolResult({ details: { tasks: "nope" } }),
		).toBeUndefined();
		expect(
			todoItemsFromToolResult({
				details: { error: "unknown action", tasks: [] },
			}),
		).toBeUndefined();
	});

	it("returns an empty list when every task is deleted", () => {
		expect(
			todoItemsFromToolResult({
				details: { tasks: [{ id: "1", subject: "Gone", status: "deleted" }] },
			}),
		).toEqual([]);
	});

	it("sends one TodoWrite card and a plan when a todo call ends", () => {
		expect(todoEnd(todoResult)).toEqual([
			{
				sessionId: "session-1",
				update: {
					sessionUpdate: "tool_call",
					toolCallId: "tool-9",
					title: "TodoWrite",
					kind: "think",
					status: "completed",
					rawInput: { todos: items },
				},
			},
			{
				sessionId: "session-1",
				update: {
					sessionUpdate: "plan",
					entries: items.map((item) => ({
						content: item.content,
						priority: "medium",
						status: item.status,
					})),
				},
			},
		]);
	});

	it("clears the plan when every task is deleted", () => {
		const notifications = todoEnd({
			details: { tasks: [{ id: "1", subject: "Gone", status: "deleted" }] },
		});
		expect(notifications[1]?.update).toEqual({
			sessionUpdate: "plan",
			entries: [],
		});
	});

	it("sends a single failed card when a todo call fails", () => {
		const notifications = todoEnd(todoResult, true);
		expect(notifications).toHaveLength(1);
		expect(notifications[0]?.update).toMatchObject({
			sessionUpdate: "tool_call",
			toolCallId: "tool-9",
			status: "failed",
		});
	});

	it("skips start and progress events for the todo tool", () => {
		for (const type of ["tool_execution_start", "tool_execution_update"]) {
			expect(
				piEventToAcpUpdates(
					"session-1",
					{ type, toolCallId: "tool-9", toolName: "todo", args: {} } as never,
					"/work/project",
				),
			).toEqual([]);
		}
	});
});

describe("inline context", () => {
	it("preserves file line metadata from resource links", () => {
		expect(
			describeResourceLink({
				name: "App.swift",
				uri: "file:///work/project/App.swift",
				_meta: { line: 42, endLine: 45 },
			}),
		).toContain("@/work/project/App.swift:42-45");
	});
});
