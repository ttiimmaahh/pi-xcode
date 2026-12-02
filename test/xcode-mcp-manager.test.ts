import { describe, expect, it, vi } from "vitest";
import {
	withPiMcpXcodeExcluded,
	XcodeMcpManager,
} from "../src/mcp/xcode-mcp-manager.js";

vi.mock("../src/mcp/xcode-mcp-client.js", () => ({
	connectXcodeMcpServer: async (server: { name: string }) => ({
		name: server.name,
		client: {},
		tools: [{ name: "BuildProject", inputSchema: { type: "object" } }],
		close: async () => {},
	}),
}));

const logger = { log: () => {}, error: () => {} } as never;

describe("withPiMcpXcodeExcluded", () => {
	it("hides the pi-mcp-adapter xcode server when Xcode tools are native", () => {
		expect(withPiMcpXcodeExcluded(["bash"], true)).toEqual([
			"bash",
			"mcp__xcode",
			"mcp__xcode__*",
		]);
	});

	it("leaves the adapter xcode server alone without native Xcode tools", () => {
		expect(withPiMcpXcodeExcluded(undefined, false)).toBeUndefined();
		expect(withPiMcpXcodeExcluded(["bash"], false)).toEqual(["bash"]);
	});
});

describe("XcodeMcpManager tool names", () => {
	it("keeps the first server's tool when two servers share a name", async () => {
		const manager = await XcodeMcpManager.connect(
			[
				{ name: "xcode-tools", command: "a", args: [], env: [] },
				{ name: "other", command: "b", args: [], env: [] },
			],
			"/work",
			{} as never,
			logger,
		);
		expect(manager?.getCustomTools()).toHaveLength(1);
		expect(manager?.canonicalToolName("BuildProject")).toBe(
			"mcp__xcode-tools__BuildProject",
		);
		expect(manager?.canonicalToolName("read")).toBeUndefined();
	});
});
