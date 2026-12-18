import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AcpClient } from "../src/acp/client.js";

class FakeSession {
	isStreaming = false;
	state = { messages: [] as Array<Record<string, unknown>> };
	prompts: Array<{ text: string; streamingBehavior?: string }> = [];
	aborted = false;
	private finish: (() => void) | undefined;

	prompt(text: string, options: { streamingBehavior?: string }) {
		const queued = this.isStreaming ? options.streamingBehavior : undefined;
		this.prompts.push({ text, streamingBehavior: queued });
		if (queued) return Promise.resolve();
		this.isStreaming = true;
		return new Promise<void>((resolve) => {
			this.finish = () => {
				this.isStreaming = false;
				this.state.messages.push({ role: "assistant", stopReason: "stop" });
				resolve();
			};
		});
	}

	completeTurn() {
		this.finish?.();
	}

	async waitForIdle() {
		while (this.isStreaming) await new Promise((r) => setTimeout(r, 5));
	}

	async abort() {
		this.aborted = true;
		await new Promise((r) => setTimeout(r, 20));
		this.completeTurn();
	}

	subscribe() {
		return () => {};
	}
}

const fake = { session: new FakeSession() };

vi.mock("../src/pi-session-manager.js", () => ({
	PiSessionManager: class {
		getSession() {
			return { acpSessionId: "s1", cwd: "/tmp", session: fake.session };
		}
		findSession() {
			return this.getSession();
		}
		async abortSession() {
			await fake.session.abort();
		}
	},
}));

const { XcodeAgent } = await import("../src/xcode-agent.js");

const logger = { enabled: false, log() {}, error() {} };

function createAgent() {
	const agent = new XcodeAgent({}, logger);
	agent.attachConnection({
		sessionUpdate: async () => {},
	} as unknown as AcpClient);
	return agent;
}

function promptRequest(text: string) {
	return { sessionId: "s1", prompt: [{ type: "text" as const, text }] };
}

describe("steering through cancel and resend", () => {
	beforeEach(() => {
		fake.session = new FakeSession();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("steers a prompt sent right after cancel without aborting Pi", async () => {
		const agent = createAgent();
		const first = agent.prompt(promptRequest("build it"));
		await vi.waitFor(() => expect(fake.session.isStreaming).toBe(true));

		await agent.cancel({ sessionId: "s1" });
		expect(await first).toEqual({ stopReason: "cancelled" });

		const second = agent.prompt(promptRequest("use Float"));
		await vi.waitFor(() => expect(fake.session.prompts).toHaveLength(2));
		fake.session.completeTurn();

		expect(await second).toEqual({ stopReason: "end_turn" });
		expect(fake.session.aborted).toBe(false);
		expect(fake.session.prompts.at(-1)).toEqual({
			text: "use Float",
			streamingBehavior: "steer",
		});
	});

	it("aborts Pi when no prompt follows the cancel", async () => {
		const agent = createAgent();
		const first = agent.prompt(promptRequest("build it"));
		await vi.waitFor(() => expect(fake.session.isStreaming).toBe(true));

		vi.useFakeTimers();
		await agent.cancel({ sessionId: "s1" });
		expect(await first).toEqual({ stopReason: "cancelled" });
		expect(fake.session.aborted).toBe(false);

		await vi.advanceTimersByTimeAsync(1600);
		expect(fake.session.aborted).toBe(true);
	});

	it("does not push the abort back when Stop is pressed again", async () => {
		const agent = createAgent();
		const first = agent.prompt(promptRequest("build it"));
		await vi.waitFor(() => expect(fake.session.isStreaming).toBe(true));

		vi.useFakeTimers();
		await agent.cancel({ sessionId: "s1" });
		await first;
		await vi.advanceTimersByTimeAsync(1000);
		await agent.cancel({ sessionId: "s1" });
		await vi.advanceTimersByTimeAsync(600);
		expect(fake.session.aborted).toBe(true);
	});

	it("waits for a running abort, then sends a late prompt as a new turn", async () => {
		const agent = createAgent();
		const first = agent.prompt(promptRequest("build it"));
		await vi.waitFor(() => expect(fake.session.isStreaming).toBe(true));

		vi.useFakeTimers();
		await agent.cancel({ sessionId: "s1" });
		await first;
		await vi.advanceTimersByTimeAsync(1500);
		expect(fake.session.aborted).toBe(true);
		expect(fake.session.isStreaming).toBe(true);

		const late = agent.prompt(promptRequest("use Float"));
		await vi.advanceTimersByTimeAsync(50);
		expect(fake.session.prompts.at(-1)).toEqual({
			text: "use Float",
			streamingBehavior: undefined,
		});
		fake.session.completeTurn();
		expect(await late).toEqual({ stopReason: "end_turn" });
	});

	it("runs an idle prompt as a normal turn", async () => {
		const agent = createAgent();
		const turn = agent.prompt(promptRequest("hello"));
		await vi.waitFor(() => expect(fake.session.isStreaming).toBe(true));
		fake.session.completeTurn();

		expect(await turn).toEqual({ stopReason: "end_turn" });
		expect(fake.session.prompts).toEqual([
			{ text: "hello", streamingBehavior: undefined },
		]);
	});
});
