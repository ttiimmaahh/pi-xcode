import { constants } from "node:fs";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import {
	createEditToolDefinition,
	createWriteToolDefinition,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { DebugLogger } from "../types.js";
import type { AcpClient } from "./client.js";

export interface XcodeFileToolOptions {
	cwd: string;
	getSessionId(): string | undefined;
	getConnection(): AcpClient | undefined;
	logger: DebugLogger;
}

export function createXcodeFileTools(
	options: XcodeFileToolOptions,
): Array<ToolDefinition<any, any, any>> {
	const readText = (path: string) => readThroughXcode(options, path);
	const writeText = (path: string, content: string) =>
		writeThroughXcode(options, path, content);
	return [
		createEditToolDefinition(options.cwd, {
			operations: {
				readFile: async (path) => Buffer.from(await readText(path), "utf8"),
				writeFile: writeText,
				access: (path) => access(path, constants.R_OK | constants.W_OK),
			},
		}),
		createWriteToolDefinition(options.cwd, {
			operations: {
				writeFile: writeText,
				mkdir: async (dir) => {
					await mkdir(dir, { recursive: true });
				},
			},
		}),
	];
}

async function readThroughXcode(
	options: XcodeFileToolOptions,
	path: string,
): Promise<string> {
	const sessionId = options.getSessionId();
	const connection = options.getConnection();
	if (!sessionId || !connection?.readTextFile) return readFile(path, "utf8");
	try {
		const response = await connection.readTextFile({ sessionId, path });
		return response.content;
	} catch (error) {
		options.logger.error("Xcode fs/read_text_file failed, reading disk", {
			path,
			error: String(error),
		});
		return readFile(path, "utf8");
	}
}

async function writeThroughXcode(
	options: XcodeFileToolOptions,
	path: string,
	content: string,
): Promise<void> {
	const sessionId = options.getSessionId();
	const connection = options.getConnection();
	if (!sessionId || !connection?.writeTextFile) {
		return writeFile(path, content, "utf8");
	}
	try {
		await connection.writeTextFile({ sessionId, path, content });
		options.logger.log("Wrote file through Xcode", { path });
	} catch (error) {
		options.logger.error("Xcode fs/write_text_file failed, writing disk", {
			path,
			error: String(error),
		});
		await writeFile(path, content, "utf8");
	}
}
