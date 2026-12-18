/// <reference types="node" />

import * as acp from "@agentclientprotocol/sdk";
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";

function writeSavedSession(): { cwd: string; sessionId: string; cleanup(): void } {
	const cwd = mkdtempSync(join(tmpdir(), "pi-xcode-smoke-"));
	const manager = SessionManager.create(cwd);
	manager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "Saved question" }],
		timestamp: Date.now(),
	});
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "Saved answer" }],
		api: "smoke",
		provider: "smoke",
		model: "smoke",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	} as Parameters<SessionManager["appendMessage"]>[0]);
	const sessionDir = manager.getSessionDir();
	return {
		cwd,
		sessionId: manager.getSessionId(),
		cleanup: () => {
			rmSync(sessionDir, { recursive: true, force: true });
			rmSync(cwd, { recursive: true, force: true });
		},
	};
}

async function main(): Promise<void> {
	const runPrompt = process.env.PI_XCODE_SMOKE_PROMPT === "1";
	const command = process.env.PI_XCODE_SMOKE_COMMAND;
	const child = spawn(
		command ?? process.execPath,
		command ? ["--debug"] : ["dist/cli.js", "--debug"],
		{
			cwd: process.cwd(),
			stdio: ["pipe", "pipe", "inherit"],
		},
	);

	const input = Writable.toWeb(child.stdin!);
	const output = Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>;
	const stream = acp.ndJsonStream(input, output);
	const saved = writeSavedSession();
	const replayed: string[] = [];

	try {
		await acp
			.client({ name: "pi-xcode-smoke" })
			.onNotification(acp.CLIENT_METHODS.session_update, (ctx) => {
				const update = ctx.params.update;
				if (
					(update.sessionUpdate === "user_message_chunk" ||
						update.sessionUpdate === "agent_message_chunk") &&
					update.content.type === "text" &&
					ctx.params.sessionId === saved.sessionId
				) {
					replayed.push(update.content.text);
				}
				if (process.env.SMOKE_LOG_UPDATES) {
					process.stderr.write(`[update] ${update.sessionUpdate}\n`);
				}
				if (
					update.sessionUpdate === "agent_message_chunk" &&
					update.content.type === "text"
				) {
					process.stderr.write(update.content.text);
				}
			})
			.onRequest(acp.CLIENT_METHODS.session_request_permission, (ctx) => ({
				outcome: {
					outcome: "selected",
					optionId:
						ctx.params.options.find((option) => option.kind.startsWith("allow"))
							?.optionId ?? "allow",
				},
			}))
			.connectWith(stream, async (agent) => {
				const init = await agent.request(acp.methods.agent.initialize, {
					protocolVersion: acp.PROTOCOL_VERSION,
					clientCapabilities: {},
					clientInfo: { name: "pi-xcode-smoke", version: "0.1.0" },
				});
				assert(
					init.protocolVersion === acp.PROTOCOL_VERSION,
					"Unexpected protocol version",
				);
				assert(init.agentInfo?.name === "pi-xcode", "Unexpected agent name");

				const session = await agent.request(acp.methods.agent.session.new, {
					cwd: process.cwd(),
					mcpServers: [],
				});
				assert(session.sessionId.length > 0, "Missing session ID");
				assert(
					session.modes?.currentModeId === "default",
					"Missing default session mode",
				);
				assert(
					session.modes.availableModes.some((mode) => mode.id === "plan"),
					"Missing plan session mode",
				);
				await agent.request(acp.methods.agent.session.setMode, {
					sessionId: session.sessionId,
					modeId: "plan",
				});
				await agent.request(acp.methods.agent.session.setMode, {
					sessionId: session.sessionId,
					modeId: "default",
				});

				if (runPrompt) {
					const prompt = agent.request(acp.methods.agent.session.prompt, {
						sessionId: session.sessionId,
						prompt: [
							{ type: "text", text: "Say hello in one short sentence." },
						],
					});
					setTimeout(
						() =>
							void agent.notify(acp.methods.agent.session.cancel, {
								sessionId: session.sessionId,
							}),
						250,
					).unref();
					const result = await prompt;
					assert(
						["end_turn", "cancelled"].includes(result.stopReason),
						`Unexpected stop reason ${result.stopReason}`,
					);
				}

				await agent.request(acp.methods.agent.session.close, {
					sessionId: session.sessionId,
				});

				assert(init.agentCapabilities?.loadSession === true, "loadSession not advertised");
				const loaded = await agent.request(acp.methods.agent.session.load, {
					sessionId: saved.sessionId,
					cwd: saved.cwd,
					mcpServers: [],
				});
				assert(loaded.modes?.currentModeId === "default", "Loaded session missing mode");
				assert(
					replayed.join("|") === "Saved question|Saved answer",
					`Unexpected replay: ${replayed.join("|")}`,
				);
				await agent.request(acp.methods.agent.session.close, {
					sessionId: saved.sessionId,
				});

				replayed.length = 0;
				const resumed = await agent.request(acp.methods.agent.session.resume, {
					sessionId: saved.sessionId,
					cwd: saved.cwd,
					mcpServers: [],
				});
				assert(resumed.modes?.currentModeId === "default", "Resumed session missing mode");
				assert(replayed.length === 0, "Resume should not replay history");
				await agent.request(acp.methods.agent.session.close, {
					sessionId: saved.sessionId,
				});

				const missing = await agent
					.request(acp.methods.agent.session.load, {
						sessionId: "00000000-0000-0000-0000-000000000000",
						cwd: saved.cwd,
						mcpServers: [],
					})
					.then(
						() => undefined,
						(error: unknown) => error as { code?: number },
					);
				assert(missing?.code === -32002, "Missing session should be -32002");
			});
	} finally {
		saved.cleanup();
		child.kill("SIGTERM");
		await Promise.race([
			once(child, "exit"),
			new Promise((resolve) => setTimeout(resolve, 1000)),
		]);
	}
}

function assert(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

main()
	.then(() => {
		process.stderr.write("pi-xcode smoke test passed\n");
	})
	.catch((error: unknown) => {
		process.stderr.write(
			`${error instanceof Error ? error.stack : String(error)}\n`,
		);
		process.exit(1);
	});
