import { readFileSync, statSync } from "node:fs";
import type * as acp from "@agentclientprotocol/sdk";
import { ensureAbsolutePath } from "../util/paths.js";

const MAX_DIFF_FILE_BYTES = 1_000_000;

export function isDiffTool(toolName: string): boolean {
	return toolName === "edit" || toolName === "write";
}

export function toolDiffContent(
	toolName: string,
	args: unknown,
	cwd: string,
): acp.ToolCallContent[] | undefined {
	const input = asRecord(args);
	if (toolName === "edit") return editDiffContent(input, cwd);
	if (toolName === "write") return writeDiffContent(input, cwd);
	return undefined;
}

function editDiffContent(
	input: Record<string, unknown>,
	cwd: string,
): acp.ToolCallContent[] | undefined {
	if (typeof input.path !== "string" || !Array.isArray(input.edits))
		return undefined;
	const path = ensureAbsolutePath(input.path, cwd);
	const diffs = input.edits.flatMap((edit): acp.ToolCallContent[] => {
		const record = asRecord(edit);
		if (
			typeof record.oldText !== "string" ||
			typeof record.newText !== "string"
		) {
			return [];
		}
		return [
			{
				type: "diff",
				path,
				oldText: record.oldText,
				newText: record.newText,
			},
		];
	});
	return diffs.length ? diffs : undefined;
}

function writeDiffContent(
	input: Record<string, unknown>,
	cwd: string,
): acp.ToolCallContent[] | undefined {
	if (typeof input.path !== "string" || typeof input.content !== "string")
		return undefined;
	const path = ensureAbsolutePath(input.path, cwd);
	const oldText = readExistingFile(path);
	if (oldText === undefined) return undefined;
	return [
		{
			type: "diff",
			path,
			oldText,
			newText: input.content,
		},
	];
}

function readExistingFile(path: string): string | null | undefined {
	try {
		const stat = statSync(path);
		if (!stat.isFile() || stat.size > MAX_DIFF_FILE_BYTES) return undefined;
		const text = readFileSync(path, "utf8");
		return text.includes("\u0000") ? undefined : text;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT"
			? null
			: undefined;
	}
}

function asRecord(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null
		? (value as Record<string, unknown>)
		: {};
}
