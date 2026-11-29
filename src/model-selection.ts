import type * as acp from "@agentclientprotocol/sdk";

export interface ModelLike {
	provider: string;
	id: string;
	name?: string;
}

export const MODEL_CONFIG_ID = "model";
export const THINKING_CONFIG_ID = "thinking";
const MAX_LISTED_MODELS = 30;

export function modelValue(model: ModelLike): string {
	return `${model.provider}/${model.id}`;
}

export function findModelByValue<T extends ModelLike>(
	models: readonly T[],
	value: string,
): T | undefined {
	return models.find((model) => modelValue(model) === value);
}

export function formatModelNotFound(
	requested: string,
	reason: string,
	available: readonly ModelLike[],
): string {
	if (available.length === 0) {
		return `pi-xcode could not use model "${requested}": ${reason}\n\nNo models have auth set up. Run \`pi\` then \`/login\`.`;
	}
	const shown = available.slice(0, MAX_LISTED_MODELS);
	const lines = shown.map((model) => `  - ${modelValue(model)}`);
	const hidden = available.length - shown.length;
	if (hidden > 0) lines.push(`  ... and ${hidden} more`);
	const list = lines.join("\n");
	return `pi-xcode could not use model "${requested}": ${reason}\n\nAvailable models:\n${list}`;
}

export function createModelConfigOption(
	available: readonly ModelLike[],
	current: ModelLike | undefined,
): acp.SessionConfigOption | undefined {
	const missingCurrent =
		current && !findModelByValue(available, modelValue(current));
	const models = missingCurrent ? [current, ...available] : available;
	if (models.length === 0) return undefined;
	const groups = new Map<string, acp.SessionConfigSelectOption[]>();
	for (const model of models) {
		const options = groups.get(model.provider) ?? [];
		options.push({ value: modelValue(model), name: model.name ?? model.id });
		groups.set(model.provider, options);
	}
	return {
		id: MODEL_CONFIG_ID,
		name: "Model",
		description: "The Pi provider and model for this conversation.",
		category: "model",
		type: "select",
		currentValue: modelValue(current ?? models[0]!),
		options: [...groups.entries()].map(([provider, options]) => ({
			group: provider,
			name: provider,
			options,
		})),
	};
}

export interface LegacyModelState {
	availableModels: { modelId: string; name: string; description?: string }[];
	currentModelId: string;
}

export function createLegacyModelState(
	available: readonly ModelLike[],
	current: ModelLike | undefined,
): LegacyModelState | undefined {
	const missingCurrent =
		current && !findModelByValue(available, modelValue(current));
	const models = missingCurrent ? [current, ...available] : available;
	if (models.length === 0) return undefined;
	return {
		availableModels: models.map((model) => ({
			modelId: modelValue(model),
			name: model.name ?? model.id,
			description: model.provider,
		})),
		currentModelId: modelValue(current ?? models[0]!),
	};
}

export function createThinkingConfigOption(
	levels: readonly string[],
	current: string,
): acp.SessionConfigOption | undefined {
	if (levels.length <= 1) return undefined;
	return {
		id: THINKING_CONFIG_ID,
		name: "Thinking",
		description: "How much the model reasons before it answers.",
		category: "thought_level",
		type: "select",
		currentValue: current,
		options: levels.map((level) => ({ value: level, name: level })),
	};
}
