import { describe, expect, it } from "vitest";
import {
	createLegacyModelState,
	createModelConfigOption,
	createThinkingConfigOption,
	findModelByValue,
	formatModelNotFound,
} from "../src/model-selection.js";

const models = [
	{ provider: "anthropic", id: "claude-opus-5-5", name: "Claude Opus 5.5" },
	{ provider: "anthropic", id: "claude-sonnet-5-5" },
	{ provider: "cloudflare-workers-ai", id: "@cf/openai/gpt-oss-120b" },
];

describe("model config option", () => {
	it("groups models by provider and marks the current one", () => {
		const option = createModelConfigOption(models, models[1]);
		expect(option?.category).toBe("model");
		expect(option?.type === "select" && option.currentValue).toBe(
			"anthropic/claude-sonnet-5-5",
		);
		expect(option?.type === "select" && option.options).toEqual([
			{
				group: "anthropic",
				name: "anthropic",
				options: [
					{ value: "anthropic/claude-opus-5-5", name: "Claude Opus 5.5" },
					{ value: "anthropic/claude-sonnet-5-5", name: "claude-sonnet-5-5" },
				],
			},
			{
				group: "cloudflare-workers-ai",
				name: "cloudflare-workers-ai",
				options: [
					{
						value: "cloudflare-workers-ai/@cf/openai/gpt-oss-120b",
						name: "@cf/openai/gpt-oss-120b",
					},
				],
			},
		]);
	});

	it("keeps the active model listed even when it is not available", () => {
		const current = { provider: "openai", id: "gpt-5.2-codex" };
		const option = createModelConfigOption(models, current);
		expect(option?.type === "select" && option.currentValue).toBe(
			"openai/gpt-5.2-codex",
		);
		expect(findModelByValue([...models, current], "openai/gpt-5.2-codex")).toBe(current);
	});

	it("is left out when no models are available", () => {
		expect(createModelConfigOption([], undefined)).toBeUndefined();
	});

	it("finds models whose ids contain slashes", () => {
		expect(
			findModelByValue(models, "cloudflare-workers-ai/@cf/openai/gpt-oss-120b"),
		).toBe(models[2]);
		expect(findModelByValue(models, "anthropic/nope")).toBeUndefined();
	});
});

describe("legacy model state", () => {
	it("lists provider/id ids with the current one selected", () => {
		const state = createLegacyModelState(models, models[0]);
		expect(state?.currentModelId).toBe("anthropic/claude-opus-5-5");
		expect(state?.availableModels).toEqual([
			{
				modelId: "anthropic/claude-opus-5-5",
				name: "Claude Opus 5.5",
				description: "anthropic",
			},
			{
				modelId: "anthropic/claude-sonnet-5-5",
				name: "claude-sonnet-5-5",
				description: "anthropic",
			},
			{
				modelId: "cloudflare-workers-ai/@cf/openai/gpt-oss-120b",
				name: "@cf/openai/gpt-oss-120b",
				description: "cloudflare-workers-ai",
			},
		]);
	});

	it("lists the active model first even when it is not available", () => {
		const current = { provider: "openai", id: "gpt-5.2-codex" };
		const state = createLegacyModelState(models, current);
		expect(state?.currentModelId).toBe("openai/gpt-5.2-codex");
		expect(state?.availableModels[0]).toEqual({
			modelId: "openai/gpt-5.2-codex",
			name: "gpt-5.2-codex",
			description: "openai",
		});
	});

	it("is left out when no models are available", () => {
		expect(createLegacyModelState([], undefined)).toBeUndefined();
	});
});

describe("thinking config option", () => {
	it("lists levels with the current one selected", () => {
		const option = createThinkingConfigOption(["off", "low", "high"], "low");
		expect(option?.category).toBe("thought_level");
		expect(option?.type === "select" && option.currentValue).toBe("low");
	});

	it("is left out when the model cannot think", () => {
		expect(createThinkingConfigOption(["off"], "off")).toBeUndefined();
	});
});

describe("model not found message", () => {
	it("lists the models the user can pick", () => {
		const message = formatModelNotFound("x/y", "model not found", models);
		expect(message).toContain('could not use model "x/y"');
		expect(message).toContain("  - anthropic/claude-opus-5-5");
	});

	it("caps long lists", () => {
		const many = Array.from({ length: 35 }, (_, i) => ({ provider: "p", id: `m${i}` }));
		const message = formatModelNotFound("x", "model not found", many);
		expect(message).toContain("  ... and 5 more");
		expect(message).not.toContain("p/m30");
	});

	it("points to login when nothing has auth", () => {
		expect(formatModelNotFound("x", "model not found", [])).toContain("/login");
	});
});
