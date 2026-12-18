import type * as acp from "@agentclientprotocol/sdk";

export interface TodoWriteItem {
	content: string;
	status: acp.PlanEntryStatus;
	activeForm: string;
}

export function todoItemsFromToolResult(
	result: unknown,
): TodoWriteItem[] | undefined {
	const details = asRecord(asRecord(result).details);
	if (details.error) return undefined;
	if (!Array.isArray(details.tasks)) return undefined;
	return details.tasks.flatMap((task): TodoWriteItem[] => {
		const record = asRecord(task);
		if (record.status === "deleted") return [];
		const content = extractTaskContent(record);
		if (!content) return [];
		return [
			{
				content,
				status: normalizeStatus(record.status),
				activeForm: firstText(record, ["activeForm"]) ?? content,
			},
		];
	});
}

export function planEntriesFromTodoItems(
	items: TodoWriteItem[],
): acp.PlanEntry[] {
	return items.map((item) => ({
		content: item.content,
		priority: "medium",
		status: item.status,
	}));
}

export function planEntriesFromToolInput(
	toolName: string,
	input: unknown,
): acp.PlanEntry[] | undefined {
	if (!isPlanToolName(toolName)) return undefined;
	const record = asRecord(input);
	const todos = Array.isArray(record.todos)
		? record.todos
		: Array.isArray(record.tasks)
			? record.tasks
			: undefined;
	if (!todos) return undefined;
	const entries = todos.flatMap((todo): acp.PlanEntry[] => {
		const todoRecord = asRecord(todo);
		const content = extractContent(todoRecord);
		if (!content) return [];
		return [
			{
				content,
				priority: normalizePriority(todoRecord.priority),
				status: normalizeStatus(todoRecord.status),
			},
		];
	});
	return entries.length ? entries : undefined;
}

function isPlanToolName(toolName: string): boolean {
	if (isTodoResultToolName(toolName)) return false;
	return /^(todo(write)?|task(create|update)?|plan(update)?)$/iu.test(toolName);
}

export function isTodoResultToolName(toolName: string): boolean {
	return toolName.toLowerCase() === "todo";
}

function extractContent(record: Record<string, unknown>): string | undefined {
	return firstText(record, ["content", "text", "task", "title", "description"]);
}

function extractTaskContent(
	record: Record<string, unknown>,
): string | undefined {
	return firstText(record, ["subject", "description"]);
}

function firstText(
	record: Record<string, unknown>,
	keys: string[],
): string | undefined {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return undefined;
}

function normalizePriority(value: unknown): acp.PlanEntryPriority {
	return value === "high" || value === "low" ? value : "medium";
}

function normalizeStatus(value: unknown): acp.PlanEntryStatus {
	if (value === "completed" || value === "in_progress") return value;
	if (value === "done" || value === "complete") return "completed";
	if (value === "active" || value === "running") return "in_progress";
	return "pending";
}

function asRecord(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null
		? (value as Record<string, unknown>)
		: {};
}
