import type * as acp from "@agentclientprotocol/sdk";
import type { AgentSession } from "@earendil-works/pi-coding-agent";

const TITLE_LIMIT = 60;

const BUILT_IN_COMMANDS: acp.AvailableCommand[] = [
	{
		name: "plan",
		description: "Plan the change first, then ask before editing",
		input: { hint: "what to plan" },
	},
];

export function usageUpdate(
	session: AgentSession,
): acp.SessionUpdate | undefined {
	const usage = session.getContextUsage();
	if (!usage || usage.tokens === null || usage.contextWindow <= 0) {
		return undefined;
	}
	const cost = session.getSessionStats().cost;
	return {
		sessionUpdate: "usage_update",
		used: Math.round(usage.tokens),
		size: usage.contextWindow,
		...(Number.isFinite(cost) && cost > 0
			? { cost: { amount: cost, currency: "USD" } }
			: {}),
	};
}

export function sessionTitle(
	session: AgentSession,
	promptText: string,
): string | undefined {
	const name = session.sessionName?.trim();
	if (name) return name;
	const line = promptText
		.split("\n")
		.map((part) => part.trim())
		.find((part) => part.length > 0);
	if (!line) return undefined;
	if (line.length <= TITLE_LIMIT) return line;
	return `${line.slice(0, TITLE_LIMIT - 3).trimEnd()}...`;
}

export function availableCommands(
	session: AgentSession,
): acp.AvailableCommand[] {
	const commands = [...BUILT_IN_COMMANDS];
	for (const template of session.promptTemplates) {
		commands.push({
			name: template.name,
			description: template.description || "Prompt template",
			...(template.argumentHint
				? { input: { hint: template.argumentHint } }
				: {}),
		});
	}
	if (session.settingsManager.getEnableSkillCommands()) {
		for (const skill of session.resourceLoader.getSkills().skills) {
			commands.push({
				name: `skill:${skill.name}`,
				description: skill.description || "Skill",
				input: { hint: "optional request" },
			});
		}
	}
	for (const command of session.extensionRunner?.getRegisteredCommands() ??
		[]) {
		commands.push({
			name: command.invocationName,
			description: command.description || "Extension command",
		});
	}
	return dedupeByName(commands);
}

function dedupeByName(commands: acp.AvailableCommand[]): acp.AvailableCommand[] {
	const seen = new Set<string>();
	return commands.filter((command) => {
		if (seen.has(command.name)) return false;
		seen.add(command.name);
		return true;
	});
}
