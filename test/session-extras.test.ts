import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
	availableCommands,
	sessionTitle,
	usageUpdate,
} from "../src/acp/session-extras.js";

function fakeSession(overrides: Record<string, unknown> = {}): AgentSession {
	return {
		sessionName: undefined,
		getContextUsage: () => ({ tokens: 1200.4, contextWindow: 200000, percent: 0.6 }),
		getSessionStats: () => ({ cost: 0.25 }),
		promptTemplates: [
			{ name: "review", description: "Review code", argumentHint: "<path>" },
			{ name: "plan", description: "Duplicate of built-in" },
		],
		settingsManager: { getEnableSkillCommands: () => true },
		resourceLoader: {
			getSkills: () => ({ skills: [{ name: "tdd", description: "Test first" }] }),
		},
		extensionRunner: {
			getRegisteredCommands: () => [{ invocationName: "subagents", description: "" }],
		},
		...overrides,
	} as unknown as AgentSession;
}

describe("session extras", () => {
	it("reports context usage and cost", () => {
		expect(usageUpdate(fakeSession())).toEqual({
			sessionUpdate: "usage_update",
			used: 1200,
			size: 200000,
			cost: { amount: 0.25, currency: "USD" },
		});
	});

	it("skips usage when the token count is unknown", () => {
		const session = fakeSession({
			getContextUsage: () => ({ tokens: null, contextWindow: 200000, percent: null }),
		});
		expect(usageUpdate(session)).toBeUndefined();
	});

	it("titles a session from its name or first prompt line", () => {
		expect(sessionTitle(fakeSession({ sessionName: "EQ work" }), "hi")).toBe("EQ work");
		expect(sessionTitle(fakeSession(), "\n  Fix the build  \nmore")).toBe("Fix the build");
		const long = sessionTitle(fakeSession(), "x".repeat(100));
		expect(long).toHaveLength(60);
		expect(long?.endsWith("...")).toBe(true);
	});

	it("lists plan, templates, skills and extension commands once each", () => {
		expect(availableCommands(fakeSession())).toEqual([
			expect.objectContaining({ name: "plan" }),
			{ name: "review", description: "Review code", input: { hint: "<path>" } },
			expect.objectContaining({ name: "skill:tdd", description: "Test first" }),
			{ name: "subagents", description: "Extension command" },
		]);
	});

	it("hides skills when skill commands are off", () => {
		const session = fakeSession({
			settingsManager: { getEnableSkillCommands: () => false },
		});
		expect(availableCommands(session).map((c) => c.name)).not.toContain("skill:tdd");
	});
});
