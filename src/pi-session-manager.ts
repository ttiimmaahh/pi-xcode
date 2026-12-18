import type { AcpClient } from "./acp/client.js";
import {
	createAgentSessionFromServices,
	createAgentSessionServices,
	initTheme,
	resolveCliModel,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type {
	AgentSession,
	AgentSessionServices,
	CreateAgentSessionFromServicesOptions,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import * as acp from "@agentclientprotocol/sdk";
import {
	XcodeMcpManager,
	withPiMcpXcodeExcluded,
} from "./mcp/xcode-mcp-manager.js";
import type { PiXcodeOptions, ThinkingLevel } from "./types.js";
import type { DebugLogger } from "./types.js";
import { createAskUserQuestionTool } from "./acp/ask-user-question-tool.js";
import { createEnterPlanModeTool } from "./acp/enter-plan-mode-tool.js";
import { createExitPlanModeTool } from "./acp/exit-plan-mode-tool.js";
import { createTodoWriteTool } from "./acp/todo-write-tool.js";
import { createWebSearchTool } from "./acp/web-search-tool.js";
import { createXcodeFileTools } from "./acp/xcode-file-tools.js";
import { ensureAbsolutePath } from "./util/paths.js";
import { formatModelNotFound } from "./model-selection.js";

type PiModel = NonNullable<AgentSession["model"]>;

export interface ManagedPiSession {
	acpSessionId: string;
	cwd: string;
	session: AgentSession;
	listAvailableModels(): readonly PiModel[];
	mcpManager?: XcodeMcpManager;
}

export interface PiSessionManagerHooks {
	getConnection(): AcpClient | undefined;
	onEnterPlanMode(sessionId: string): Promise<void> | void;
	onExitPlanApproved(sessionId: string): Promise<void> | void;
	onExitPlanRejected(sessionId: string): Promise<void> | void;
	onNotify?(
		sessionId: string,
		message: string,
		type?: "info" | "warning" | "error",
	): void;
	onWidget?(sessionId: string, key: string, content: unknown): void;
	clientCanEditFiles?(): boolean;
}

export class PiSessionManager {
	private readonly sessions = new Map<string, ManagedPiSession>();

	constructor(
		private readonly options: PiXcodeOptions,
		private readonly logger: DebugLogger,
		private readonly hooks?: PiSessionManagerHooks,
	) {}

	async createSession(
		cwdInput: string,
		mcpServers?: acp.McpServer[],
		existingSessionId?: string,
	): Promise<ManagedPiSession> {
		const cwd = ensureAbsolutePath(cwdInput);
		const sessionManager = existingSessionId
			? this.openExistingSession(cwd, existingSessionId)
			: SessionManager.create(cwd);
		const mcpManager = await XcodeMcpManager.connect(
			mcpServers,
			cwd,
			this.options,
			this.logger,
		);
		const settingsManager = SettingsManager.create(cwd);
		const services = await createAgentSessionServices({ cwd, settingsManager });
		const configuredModels = services.modelRuntime.getModels();
		const availableModels = await services.modelRuntime.getAvailable();
		this.logger.log("Pi services created", {
			cwd: services.cwd,
			agentDir: services.agentDir,
			diagnosticCount: services.diagnostics.length,
			availableModelCount: availableModels.length,
			configuredModelCount: configuredModels.length,
			configuredProviders: summarizeProviders(configuredModels),
			availableProviders: summarizeProviders(availableModels),
			settings: {
				defaultProvider: settingsManager.getDefaultProvider(),
				defaultModel: settingsManager.getDefaultModel(),
				defaultThinkingLevel: settingsManager.getDefaultThinkingLevel(),
			},
		});
		for (const diagnostic of services.diagnostics) {
			this.logger.log("Pi service diagnostic", diagnostic);
		}

		const createOptions: CreateAgentSessionFromServicesOptions = {
			services,
			sessionManager,
		};
		try {
			const requested = this.resolveRequestedModel(services, availableModels);
			if (requested?.model) createOptions.model = requested.model;
			if (requested?.thinkingLevel)
				createOptions.thinkingLevel = requested.thinkingLevel;
		} catch (error) {
			this.logger.error("Requested model rejected", error);
			await mcpManager?.dispose();
			throw error;
		}

		if (this.options.tools) createOptions.tools = this.options.tools;
		const excludeTools = withPiMcpXcodeExcluded(
			this.options.excludeTools,
			(mcpManager?.getCustomTools().length ?? 0) > 0,
		);
		if (excludeTools) createOptions.excludeTools = excludeTools;
		if (this.options.thinking)
			createOptions.thinkingLevel = this.options.thinking;
		const customTools: Array<ToolDefinition<any, any, any>> = [];
		let acpSessionId: string | undefined;
		const getSessionId = () => acpSessionId;
		if (this.hooks) {
			customTools.push(
				createAskUserQuestionTool({
					name: "ask_user_question",
					getSessionId,
					getConnection: this.hooks.getConnection,
				}),
				createAskUserQuestionTool({
					name: "AskUserQuestion",
					getSessionId,
					getConnection: this.hooks.getConnection,
				}),
				createEnterPlanModeTool({
					name: "EnterPlanMode",
					getSessionId,
					onEnterPlanMode: this.hooks.onEnterPlanMode,
				}),
				createEnterPlanModeTool({
					name: "enter_plan_mode",
					getSessionId,
					onEnterPlanMode: this.hooks.onEnterPlanMode,
				}),
				createExitPlanModeTool({
					name: "ExitPlanMode",
					getSessionId,
					getConnection: this.hooks.getConnection,
					onApproved: this.hooks.onExitPlanApproved,
					onRejected: this.hooks.onExitPlanRejected,
				}),
				createExitPlanModeTool({
					name: "exit_plan_mode",
					getSessionId,
					getConnection: this.hooks.getConnection,
					onApproved: this.hooks.onExitPlanApproved,
					onRejected: this.hooks.onExitPlanRejected,
				}),
				createTodoWriteTool({
					name: "TodoWrite",
					getSessionId,
					getConnection: this.hooks.getConnection,
				}),
				createTodoWriteTool({
					name: "todo_write",
					getSessionId,
					getConnection: this.hooks.getConnection,
				}),
				createWebSearchTool({ name: "WebSearch" }),
				createWebSearchTool({ name: "web_search_alias" }),
			);
		}
		if (this.options.xcodeFileWrites && this.hooks?.clientCanEditFiles?.()) {
			customTools.push(
				...createXcodeFileTools({
					cwd,
					getSessionId,
					getConnection: this.hooks.getConnection,
					logger: this.logger,
				}),
			);
			this.logger.log("Routing edit/write through Xcode fs methods");
		}
		const mcpCustomTools = mcpManager?.getCustomTools();
		if (mcpCustomTools && mcpCustomTools.length > 0) {
			customTools.push(...mcpCustomTools);
			this.logger.log("Adding MCP custom tools to Pi session", {
				toolCount: mcpCustomTools.length,
				tools: mcpCustomTools.map((tool) => tool.name),
			});
		}
		if (customTools.length > 0) createOptions.customTools = customTools;

		const { session, modelFallbackMessage } =
			await createAgentSessionFromServices(createOptions);
		if (modelFallbackMessage)
			this.logger.log("Pi model fallback", { message: modelFallbackMessage });

		initTheme(settingsManager.getTheme(), false);
		const baseUi = session.extensionRunner.getUIContext();
		await session.bindExtensions({
			mode: "rpc",
			uiContext: {
				...baseUi,
				notify: (message, type) =>
					this.hooks?.onNotify?.(session.sessionId, message, type),
				setWidget: (key: string, content: unknown) =>
					this.hooks?.onWidget?.(session.sessionId, key, content),
			},
		});
		this.logger.log("Bound Pi extensions", {
			acpSessionId: session.sessionId,
			mode: "rpc",
		});

		acpSessionId = session.sessionId;
		const managed: ManagedPiSession = {
			acpSessionId,
			cwd,
			session,
			listAvailableModels: () => services.modelRuntime.getAvailableSnapshot(),
			mcpManager,
		};
		this.sessions.set(managed.acpSessionId, managed);
		this.logger.log("Created Pi session", {
			acpSessionId: managed.acpSessionId,
			cwd,
			sessionFile: session.sessionFile,
			provider: session.model?.provider,
			model: session.model?.id,
			modelName: session.model?.name,
			thinkingLevel: session.thinkingLevel,
			activeTools: session.getActiveToolNames(),
			toolCount: session.getAllTools().length,
		});
		return managed;
	}

	private openExistingSession(cwd: string, sessionId: string): SessionManager {
		const path = SessionManager.findById(cwd, sessionId);
		if (!path) {
			this.logger.log("Pi session file not found", { cwd, sessionId });
			throw acp.RequestError.sessionNotFound(sessionId);
		}
		this.logger.log("Opening Pi session file", { sessionId, path });
		return SessionManager.open(path, undefined, cwd);
	}

	private resolveRequestedModel(
		services: AgentSessionServices,
		availableModels: readonly PiModel[],
	): { model: PiModel; thinkingLevel?: ThinkingLevel } | undefined {
		const { provider, model } = this.options;
		if (!provider && !model) return undefined;
		const requested = [provider, model].filter(Boolean).join("/");
		if (!model) {
			const wanted = provider!.toLowerCase();
			const first = availableModels.find(
				(m) => m.provider.toLowerCase() === wanted,
			);
			if (first) return { model: first };
			throw new Error(
				formatModelNotFound(requested, "provider has no usable models", availableModels),
			);
		}
		const result = resolveCliModel({
			cliProvider: provider,
			cliModel: model,
			modelRuntime: services.modelRuntime,
		});
		if (result.warning) this.logger.log("Pi model warning", { warning: result.warning });
		const found = result.model;
		if (found && !availableModels.some((m) => isSameModel(m, found))) {
			const reason = services.modelRuntime.hasConfiguredAuth(found.provider)
				? "model not found"
				: `no auth configured for provider "${found.provider}"`;
			this.logger.log("Requested model not usable", { requested, reason });
			throw new Error(formatModelNotFound(requested, reason, availableModels));
		}
		if (found) {
			this.logger.log("Resolved requested model", {
				requested,
				provider: found.provider,
				model: found.id,
				thinkingLevel: result.thinkingLevel,
			});
			return { model: found, thinkingLevel: result.thinkingLevel };
		}
		const reason = result.error ?? "model not found";
		this.logger.log("Requested model not found", { requested, reason });
		throw new Error(formatModelNotFound(requested, reason, availableModels));
	}

	getSession(acpSessionId: string): ManagedPiSession {
		const managed = this.sessions.get(acpSessionId);
		if (!managed) throw new Error(`Unknown session: ${acpSessionId}`);
		return managed;
	}

	findSession(acpSessionId: string): ManagedPiSession | undefined {
		return this.sessions.get(acpSessionId);
	}

	async abortSession(acpSessionId: string): Promise<void> {
		const managed = this.sessions.get(acpSessionId);
		if (!managed) return;
		await managed.session.abort();
	}

	async closeSession(acpSessionId: string): Promise<void> {
		const managed = this.sessions.get(acpSessionId);
		if (!managed) return;
		await managed.session.abort();
		managed.session.dispose();
		await managed.mcpManager?.dispose();
		this.sessions.delete(acpSessionId);
		this.logger.log("Closed Pi session", { acpSessionId });
	}

	async dispose(): Promise<void> {
		await Promise.all(
			[...this.sessions.keys()].map((sessionId) =>
				this.closeSession(sessionId),
			),
		);
	}
}

function isSameModel(left: PiModel, right: PiModel): boolean {
	return left.provider === right.provider && left.id === right.id;
}

function summarizeProviders(
	models: ReadonlyArray<{ provider: string }>,
): Array<{ provider: string; modelCount: number }> {
	const counts = new Map<string, number>();
	for (const model of models) {
		counts.set(model.provider, (counts.get(model.provider) ?? 0) + 1);
	}
	return [...counts.entries()]
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([provider, modelCount]) => ({ provider, modelCount }));
}
