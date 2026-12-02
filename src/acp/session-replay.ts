import type * as acp from "@agentclientprotocol/sdk";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
	piEventToAcpUpdates,
	type McpToolNamer,
} from "../translators/pi-to-acp.js";

type SessionUpdate = acp.SessionNotification["update"];

interface ReplayEntry {
	type: string;
	message?: unknown;
}

interface ReplayBlock {
	type?: unknown;
	text?: unknown;
	thinking?: unknown;
	data?: unknown;
	mimeType?: unknown;
	id?: unknown;
	name?: unknown;
	arguments?: unknown;
}

interface ReplayMessage {
	role?: unknown;
	content?: unknown;
	timestamp?: unknown;
	toolCallId?: unknown;
	toolName?: unknown;
	details?: unknown;
	isError?: unknown;
}

const XCODE_CONTEXT_PREFIXES = ["<system-reminder>", "Project structure ("];
const XCODE_PROJECT_MARKER = "Project structure (";
const XCODE_REMINDER_END = "</system-reminder>";

export function replayNotifications(
	sessionId: string,
	entries: readonly ReplayEntry[],
	cwd: string,
	mcpToolName?: McpToolNamer,
): acp.SessionNotification[] {
	const replay = (event: AgentSessionEvent) =>
		piEventToAcpUpdates(sessionId, event, cwd, mcpToolName);
	const toNotifications = (updates: SessionUpdate[]) =>
		updates.map((update) => ({ sessionId, update }));

	const notifications = entries.flatMap((entry) => {
		if (entry.type !== "message") return [];
		const message = (entry.message ?? {}) as ReplayMessage;
		switch (message.role) {
			case "user":
				return toNotifications(userUpdates(message));
			case "assistant":
				return assistantNotifications(message, replay, toNotifications);
			case "toolResult":
				return replay(toolEndEvent(message));
			default:
				return [];
		}
	});
	return [
		...notifications.map(withoutDiffs),
		...toNotifications(unfinishedToolUpdates(notifications)),
	];
}

export function stripXcodeContext(text: string): string {
	if (!XCODE_CONTEXT_PREFIXES.some((prefix) => text.startsWith(prefix)))
		return text;
	const project = text.indexOf(XCODE_PROJECT_MARKER);
	const reminderEnd = text.indexOf(XCODE_REMINDER_END);
	const start =
		project >= 0 ? project : reminderEnd >= 0 ? reminderEnd : 0;
	const split = text.indexOf("\n\n\n", start);
	if (split < 0) return text;
	const rest = text.slice(split).trim();
	return rest || text;
}

function withoutDiffs(
	notification: acp.SessionNotification,
): acp.SessionNotification {
	const update = notification.update;
	if (update.sessionUpdate !== "tool_call" || !update.content) return notification;
	const content = update.content.filter((item) => item.type !== "diff");
	return {
		...notification,
		update: { ...update, content: content.length ? content : undefined },
	};
}

function unfinishedToolUpdates(
	notifications: acp.SessionNotification[],
): SessionUpdate[] {
	const open = new Set<string>();
	for (const { update } of notifications) {
		if (
			update.sessionUpdate === "tool_call" &&
			update.status !== "completed" &&
			update.status !== "failed"
		)
			open.add(update.toolCallId);
		if (
			update.sessionUpdate === "tool_call_update" &&
			(update.status === "completed" || update.status === "failed")
		)
			open.delete(update.toolCallId);
	}
	return [...open].map((toolCallId) => ({
		sessionUpdate: "tool_call_update",
		toolCallId,
		status: "failed",
	}));
}

function userUpdates(message: ReplayMessage): SessionUpdate[] {
	const messageId = `user-${String(message.timestamp ?? "")}`;
	return blocksOf(message.content).flatMap((block): SessionUpdate[] => {
		if (block.type === "text" && typeof block.text === "string") {
			const text = stripXcodeContext(block.text);
			if (!text) return [];
			return [
				{
					sessionUpdate: "user_message_chunk",
					messageId,
					content: { type: "text", text },
				},
			];
		}
		if (
			block.type === "image" &&
			typeof block.data === "string" &&
			typeof block.mimeType === "string"
		) {
			return [
				{
					sessionUpdate: "user_message_chunk",
					messageId,
					content: { type: "image", data: block.data, mimeType: block.mimeType },
				},
			];
		}
		return [];
	});
}

function assistantNotifications(
	message: ReplayMessage,
	replay: (event: AgentSessionEvent) => acp.SessionNotification[],
	toNotifications: (updates: SessionUpdate[]) => acp.SessionNotification[],
): acp.SessionNotification[] {
	const messageId = `assistant-${String(message.timestamp ?? "")}`;
	return blocksOf(message.content).flatMap((block) => {
		if (block.type === "text" && typeof block.text === "string" && block.text) {
			return toNotifications([
				{
					sessionUpdate: "agent_message_chunk",
					messageId,
					content: { type: "text", text: block.text },
				},
			]);
		}
		if (
			block.type === "thinking" &&
			typeof block.thinking === "string" &&
			block.thinking
		) {
			return toNotifications([
				{
					sessionUpdate: "agent_thought_chunk",
					messageId: `${messageId}-thought`,
					content: { type: "text", text: block.thinking },
				},
			]);
		}
		if (
			block.type === "toolCall" &&
			typeof block.id === "string" &&
			typeof block.name === "string"
		) {
			return replay({
				type: "tool_execution_start",
				toolCallId: block.id,
				toolName: block.name,
				args: block.arguments,
			} as AgentSessionEvent);
		}
		return [];
	});
}

function toolEndEvent(message: ReplayMessage): AgentSessionEvent {
	return {
		type: "tool_execution_end",
		toolCallId: String(message.toolCallId ?? ""),
		toolName: String(message.toolName ?? ""),
		result: { content: message.content, details: message.details },
		isError: message.isError === true,
	} as AgentSessionEvent;
}

function blocksOf(content: unknown): ReplayBlock[] {
	if (typeof content === "string") return [{ type: "text", text: content }];
	if (!Array.isArray(content)) return [];
	return content.filter(
		(block): block is ReplayBlock => typeof block === "object" && block !== null,
	);
}
