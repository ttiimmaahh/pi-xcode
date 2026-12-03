import * as acp from "@agentclientprotocol/sdk";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { AcpClient } from "./acp/client.js";
import { PiSessionManager } from "./pi-session-manager.js";
import type { ManagedPiSession } from "./pi-session-manager.js";
import { acpPromptToPiPrompt } from "./translators/acp-to-pi.js";
import { piEventToAcpUpdates } from "./translators/pi-to-acp.js";
import { replayNotifications } from "./acp/session-replay.js";
import {
	parseSubagentSnapshot,
	SUBAGENT_WIDGET_KEY,
	SubagentProgressTracker,
	toolStatusFor,
} from "./acp/subagent-progress.js";
import {
	SubagentFileChanges,
	type SubagentRunOutcome,
} from "./acp/subagent-file-changes.js";
import {
	availableCommands,
	sessionTitle,
	usageUpdate,
} from "./acp/session-extras.js";
import { defaultDebugLogPath } from "./util/debug.js";
import type { DebugLogger, PiXcodeOptions } from "./types.js";
import {
	createLegacyModelState,
	createModelConfigOption,
	createThinkingConfigOption,
	findModelByValue,
	MODEL_CONFIG_ID,
	THINKING_CONFIG_ID,
} from "./model-selection.js";
import type { LegacyModelState } from "./model-selection.js";

type SessionModeId = "default" | "plan";

const SUBAGENT_HOLD_RECHECK_MS = 5000;
const SUBAGENT_STALE_MS = 10 * 60 * 1000;
const SUBAGENT_REPORT_GRACE_MS = 2000;
const STEER_WINDOW_MS = 1500;

export class XcodeAgent {
	private readonly piSessions: PiSessionManager;
	private connection: AcpClient | undefined;
	private readonly cancelledPrompts = new Set<string>();
	private readonly sessionModes = new Map<string, SessionModeId>();
	private readonly sessionSubscriptions = new Map<string, () => void>();
	private readonly toolsBeforePlanMode = new Map<string, string[]>();
	private readonly subagentProgress = new SubagentProgressTracker();
	private readonly livePrompts = new Map<string, number>();
	private clientSupportsSubagents = false;
	private clientCanEditFiles = false;
	private readonly titledSessions = new Set<string>();
	private readonly reopening = new Map<string, Promise<ManagedPiSession>>();
	private readonly subagentFiles = new SubagentFileChanges({
		isLive: (sessionId) => this.livePrompts.has(sessionId),
		useChildSessions: () => this.clientSupportsSubagents,
		send: (notification) => void this.sendUpdate(notification),
	});
	private readonly subagentHolds = new Map<string, Set<() => void>>();
	private readonly pendingAborts = new Map<string, NodeJS.Timeout>();
	private readonly promptDetachers = new Map<string, () => void>();
	private readonly runningAborts = new Map<string, Promise<void>>();
	private readonly holdForSubagentsEnabled: boolean;

	private readonly debugLogPath: string;

	constructor(
		options: PiXcodeOptions,
		private readonly logger: DebugLogger,
	) {
		this.debugLogPath = options.debugLogPath ?? defaultDebugLogPath();
		this.holdForSubagentsEnabled = !options.noSubagentHold;
		this.piSessions = new PiSessionManager(options, logger, {
			getConnection: () => this.connection,
			clientCanEditFiles: () => this.clientCanEditFiles,
			onEnterPlanMode: (sessionId) => this.activatePlanMode(sessionId),
			onExitPlanApproved: (sessionId) => this.activateDefaultMode(sessionId),
			onExitPlanRejected: (sessionId) => this.activatePlanMode(sessionId),
			onNotify: (sessionId, message, type) => {
				void this.sendUpdate(
					createVisiblePiErrorUpdate(
						sessionId,
						formatExtensionNotice(message, type),
					),
				);
			},
			onWidget: (sessionId, key, content) => {
				if (key !== SUBAGENT_WIDGET_KEY) return;
				if (!this.sessionSubscriptions.has(sessionId)) return;
				const snapshot = parseSubagentSnapshot(content);
				if (!snapshot && content !== undefined) return;
				const live = this.livePrompts.has(sessionId);
				const notifications = this.subagentProgress.update(
					sessionId,
					snapshot,
					live,
				);
				for (const notification of notifications) {
					void this.sendUpdate(notification);
				}
				this.syncSubagentFiles(sessionId, snapshot?.runs ?? []);
				if (this.subagentProgress.hasRunning(sessionId)) return;
				this.releaseHolds(sessionId);
			},
		});
	}

	private syncSubagentFiles(
		sessionId: string,
		runs: Array<{ id?: unknown; label?: unknown; state?: unknown }>,
	): void {
		const managed = this.piSessions.findSession(sessionId);
		if (!managed) return;
		const refs = runs.flatMap((run) =>
			typeof run.id === "string" && run.id
				? [
						{
							id: run.id,
							label:
								typeof run.label === "string" && run.label
									? run.label
									: "Subagent",
							outcome: runOutcome(run.state),
						},
					]
				: [],
		);
		this.subagentFiles.sync(sessionId, managed.cwd, refs);
	}

	attachConnection(connection: AcpClient): void {
		this.connection = connection;
	}

	async initialize(
		params: acp.InitializeRequest,
	): Promise<acp.InitializeResponse> {
		this.clientSupportsSubagents = params.clientCapabilities?.subagents != null;
		const fs = params.clientCapabilities?.fs;
		this.clientCanEditFiles = Boolean(fs?.readTextFile && fs?.writeTextFile);
		const response: acp.InitializeResponse = {
			protocolVersion: acp.PROTOCOL_VERSION,
			agentCapabilities: {
				loadSession: true,
				promptCapabilities: {
					image: true,
					embeddedContext: true,
				},
				sessionCapabilities: {
					close: {},
					resume: {},
				},
			},
			agentInfo: {
				name: "pi-xcode",
				title: "Pi for Xcode",
				version: "0.1.0",
			},
			authMethods: [],
		};
		this.logger.log("initialize", {
			clientInfo: params.clientInfo,
			clientCapabilities: params.clientCapabilities,
			protocolVersion: params.protocolVersion,
			agentInfo: response.agentInfo,
			agentCapabilities: response.agentCapabilities,
		});
		return response;
	}

	async authenticate(
		_params: acp.AuthenticateRequest,
	): Promise<acp.AuthenticateResponse> {
		this.logger.log("authenticate noop");
		return {};
	}

	async newSession(
		params: acp.NewSessionRequest,
	): Promise<acp.NewSessionResponse & { models?: LegacyModelState }> {
		this.logger.log("session/new", {
			cwd: params.cwd,
			mcpServerCount: params.mcpServers?.length ?? 0,
			mcpServers: summarizeMcpServers(params.mcpServers ?? []),
			additionalDirectories: params.additionalDirectories,
		});

		if (params.mcpServers && params.mcpServers.length > 0) {
			this.logger.log("Ignoring Xcode-provided MCP servers for v1", {
				mcpServers: summarizeMcpServers(params.mcpServers),
			});
		}

		const managed = await this.openSession(params.cwd, params.mcpServers);
		return { sessionId: managed.acpSessionId, ...this.sessionState(managed) };
	}

	async loadSession(
		params: acp.LoadSessionRequest,
	): Promise<acp.LoadSessionResponse & { models?: LegacyModelState }> {
		this.logger.log("session/load", {
			sessionId: params.sessionId,
			cwd: params.cwd,
			mcpServerCount: params.mcpServers?.length ?? 0,
		});
		const managed = await this.reopenSession(params);
		await this.replayHistory(managed);
		return this.sessionState(managed);
	}

	async resumeSession(
		params: acp.ResumeSessionRequest,
	): Promise<acp.ResumeSessionResponse & { models?: LegacyModelState }> {
		this.logger.log("session/resume", {
			sessionId: params.sessionId,
			cwd: params.cwd,
			mcpServerCount: params.mcpServers?.length ?? 0,
		});
		const managed = await this.reopenSession(params);
		return this.sessionState(managed);
	}

	private async reopenSession(params: {
		sessionId: string;
		cwd: string;
		mcpServers?: acp.McpServer[];
	}): Promise<ManagedPiSession> {
		const existing = this.piSessions.findSession(params.sessionId);
		if (existing) return existing;
		const pending = this.reopening.get(params.sessionId);
		if (pending) return pending;
		const opening = this.openSession(
			params.cwd,
			params.mcpServers,
			params.sessionId,
		);
		this.reopening.set(params.sessionId, opening);
		try {
			const managed = await opening;
			this.sendTitle(managed, managed.session.sessionName);
			return managed;
		} finally {
			this.reopening.delete(params.sessionId);
		}
	}

	private async openSession(
		cwd: string,
		mcpServers: acp.McpServer[] | undefined,
		existingSessionId?: string,
	): Promise<ManagedPiSession> {
		let managed: ManagedPiSession;
		try {
			managed = await this.piSessions.createSession(
				cwd,
				mcpServers,
				existingSessionId,
			);
		} catch (error) {
			if (error instanceof acp.RequestError) throw error;
			const message = error instanceof Error ? error.message : String(error);
			throw acp.RequestError.invalidParams({ cwd }, message);
		}
		this.subscribeSession(managed);
		this.sessionModes.set(managed.acpSessionId, "default");
		setImmediate(() => this.sendAvailableCommands(managed));
		return managed;
	}

	private sessionState(managed: ManagedPiSession) {
		const sessionId = managed.acpSessionId;
		return {
			modes: createSessionModeState(this.sessionModes.get(sessionId) ?? "default"),
			configOptions: this.buildConfigOptions(sessionId),
			models: this.buildLegacyModels(sessionId),
		};
	}

	private async replayHistory(managed: ManagedPiSession): Promise<void> {
		const notifications = replayNotifications(
			managed.acpSessionId,
			managed.session.sessionManager.getBranch(),
			managed.cwd,
			(toolName) => managed.mcpManager?.canonicalToolName(toolName),
		);
		this.logger.log("Replaying Pi session history", {
			sessionId: managed.acpSessionId,
			updateCount: notifications.length,
		});
		for (const notification of notifications) {
			await this.sendUpdate(notification);
		}
		this.sendUsage(managed);
	}

	async setSessionModelLegacy(
		params: { sessionId: string; modelId: string },
	): Promise<Record<string, never>> {
		this.logger.log("session/set_model", {
			sessionId: params.sessionId,
			modelId: params.modelId,
		});
		await this.setSessionModel(params.sessionId, params.modelId);
		return {};
	}

	async setSessionMode(
		params: acp.SetSessionModeRequest,
	): Promise<acp.SetSessionModeResponse> {
		const modeId = normalizeSessionMode(params.modeId);
		if (modeId === "plan") {
			this.activatePlanMode(params.sessionId);
		} else {
			this.activateDefaultMode(params.sessionId);
		}
		this.logger.log("session/set_mode", {
			sessionId: params.sessionId,
			modeId,
		});
		await this.sendCurrentModeUpdate(params.sessionId, modeId);
		return {};
	}

	async setSessionConfigOption(
		params: acp.SetSessionConfigOptionRequest,
	): Promise<acp.SetSessionConfigOptionResponse> {
		if (typeof params.value !== "string") {
			return { configOptions: this.buildConfigOptions(params.sessionId) };
		}
		if (params.configId === "mode") {
			await this.setSessionMode({
				sessionId: params.sessionId,
				modeId: params.value,
			});
		}
		if (params.configId === MODEL_CONFIG_ID) {
			await this.setSessionModel(params.sessionId, params.value);
		}
		if (params.configId === THINKING_CONFIG_ID) {
			this.setSessionThinking(params.sessionId, params.value);
		}
		return { configOptions: this.buildConfigOptions(params.sessionId) };
	}

	private setSessionThinking(sessionId: string, value: string): void {
		const { session } = this.piSessions.getSession(sessionId);
		const level = session
			.getAvailableThinkingLevels()
			.find((available) => available === value);
		if (!level) {
			throw acp.RequestError.invalidParams({ value }, `Unknown thinking level: ${value}`);
		}
		session.setThinkingLevel(level);
		this.logger.log("Changed thinking level", {
			sessionId,
			thinkingLevel: session.thinkingLevel,
		});
	}

	private async setSessionModel(sessionId: string, value: string): Promise<void> {
		const managed = this.piSessions.getSession(sessionId);
		const model = findModelByValue(managed.listAvailableModels(), value);
		if (!model) throw acp.RequestError.invalidParams({ value }, `Unknown model: ${value}`);
		const previousThinking = managed.session.thinkingLevel;
		try {
			await managed.session.setModel(model);
		} catch (error) {
			this.logger.error("Failed to change model", error);
			const message = error instanceof Error ? error.message : String(error);
			throw acp.RequestError.invalidParams({ value }, message);
		}
		if (managed.session.getAvailableThinkingLevels().includes(previousThinking)) {
			managed.session.setThinkingLevel(previousThinking);
		}
		this.logger.log("Changed model", {
			sessionId,
			provider: model.provider,
			model: model.id,
			thinkingLevel: managed.session.thinkingLevel,
		});
		this.sendUsage(managed);
	}

	private buildLegacyModels(sessionId: string): LegacyModelState | undefined {
		const managed = this.piSessions.getSession(sessionId);
		return createLegacyModelState(
			managed.listAvailableModels(),
			managed.session.model,
		);
	}

	private buildConfigOptions(sessionId: string): acp.SessionConfigOption[] {
		const managed = this.piSessions.getSession(sessionId);
		const { session } = managed;
		const options = createSessionConfigOptions(
			this.sessionModes.get(sessionId) ?? "default",
		);
		const model = createModelConfigOption(
			managed.listAvailableModels(),
			session.model,
		);
		if (model) options.push(model);
		const thinking = createThinkingConfigOption(
			session.getAvailableThinkingLevels(),
			session.thinkingLevel,
		);
		if (thinking) options.push(thinking);
		return options;
	}

	async prompt(params: acp.PromptRequest): Promise<acp.PromptResponse> {
		this.requireConnection();
		const managed = this.piSessions.getSession(params.sessionId);
		const holdResolvers = new Set<() => void>();
		const prompt = acpPromptToPiPrompt(params.prompt);
		const planRequest = detectPlanRequest(prompt.text);
		let mode = this.sessionModes.get(params.sessionId) ?? "default";
		if (planRequest.isPlanRequest) {
			mode = "plan";
			this.activatePlanMode(params.sessionId);
			await this.sendCurrentModeUpdate(params.sessionId, mode);
		} else if (mode === "plan") {
			this.enterPlanMode(managed);
		}
		this.cancelledPrompts.delete(params.sessionId);
		const runningAbort = this.runningAborts.get(params.sessionId);
		if (runningAbort) await runningAbort;

		try {
			this.livePrompts.set(
				params.sessionId,
				(this.livePrompts.get(params.sessionId) ?? 0) + 1,
			);
			for (const notification of this.subagentProgress.resume(
				params.sessionId,
			)) {
				void this.sendUpdate(notification);
			}
			this.subagentFiles.drain(params.sessionId);
			this.sendFirstTitle(
				managed,
				planRequest.isPlanRequest ? planRequest.text : prompt.text,
			);
			const promptText =
				mode === "plan" ? createPlanModePrompt(planRequest.text) : prompt.text;
			const interrupted = this.takePendingAbort(params.sessionId);
			const busy = managed.session.isStreaming;
			this.logger.log("session/prompt", {
				sessionId: params.sessionId,
				mode,
				isPlanRequest: planRequest.isPlanRequest,
				busy,
				steer: busy,
				interrupted,
				textLength: promptText.length,
				imageCount: prompt.images.length,
			});
			const turn = runPiTurn(managed, promptText, prompt.images);
			const detached = await this.waitUnlessDetached(params.sessionId, turn);
			if (detached) {
				this.logger.log("session/prompt detached for steering", {
					sessionId: params.sessionId,
				});
				return { stopReason: "cancelled" };
			}
			let lastMessage = managed.session.state.messages.at(-1);
			let piStopReason = getPiStopReason(managed);
			if (lastMessage?.role === "assistant" && piStopReason === "error") {
				await this.sendUpdate(
					createVisiblePiErrorUpdate(
						params.sessionId,
						formatVisiblePiError(
							managed,
							lastMessage.errorMessage,
							this.debugLogPath,
						),
					),
				);
			} else if (mode === "plan" && lastMessage?.role === "assistant") {
				await this.offerPlanForImplementation(
					params.sessionId,
					managed,
					assistantMessageText(lastMessage),
				);
			}
			if (this.holdForSubagentsEnabled) {
				await this.holdForSubagents(params.sessionId, managed, holdResolvers);
			}
			lastMessage = managed.session.state.messages.at(-1);
			piStopReason = getPiStopReason(managed);
			const stopReason = this.cancelledPrompts.has(params.sessionId)
				? "cancelled"
				: mapPiStopReason(piStopReason);
			this.logger.log("session/prompt completed", {
				sessionId: params.sessionId,
				acpStopReason: stopReason,
				piStopReason,
				lastRole: lastMessage?.role,
				lastError:
					lastMessage?.role === "assistant"
						? lastMessage.errorMessage
						: undefined,
			});
			return { stopReason };
		} catch (error) {
			if (this.cancelledPrompts.has(params.sessionId)) {
				this.logger.log("session/prompt cancelled", {
					sessionId: params.sessionId,
				});
				return { stopReason: "cancelled" };
			}
			this.logger.error("Pi prompt failed", error);
			await this.sendUpdate(
				createVisiblePiErrorUpdate(
					params.sessionId,
					formatVisiblePiError(managed, errorMessage(error), this.debugLogPath),
				),
			);
			return { stopReason: "end_turn" };
		} finally {
			this.cancelledPrompts.delete(params.sessionId);
			this.endLivePrompt(params.sessionId);
			this.dropHoldResolvers(params.sessionId, holdResolvers);
		}
	}

	private endLivePrompt(sessionId: string): void {
		const count = (this.livePrompts.get(sessionId) ?? 1) - 1;
		if (count > 0) {
			this.livePrompts.set(sessionId, count);
			return;
		}
		this.subagentFiles.drain(sessionId);
		this.livePrompts.delete(sessionId);
		for (const notification of this.subagentProgress.pause(sessionId)) {
			void this.sendUpdate(notification);
		}
	}

	private async waitUnlessDetached(
		sessionId: string,
		work: Promise<void>,
	): Promise<boolean> {
		work.catch(() => {});
		let detach = () => {};
		const detached = new Promise<boolean>((resolve) => {
			detach = () => resolve(true);
		});
		this.promptDetachers.set(sessionId, detach);
		try {
			return await Promise.race([work.then(() => false), detached]);
		} finally {
			if (this.promptDetachers.get(sessionId) === detach) {
				this.promptDetachers.delete(sessionId);
			}
		}
	}

	private deferAbort(sessionId: string): void {
		if (this.pendingAborts.has(sessionId)) return;
		const timer = setTimeout(() => {
			this.pendingAborts.delete(sessionId);
			this.abortAfterWindow(sessionId);
		}, STEER_WINDOW_MS);
		this.pendingAborts.set(sessionId, timer);
		this.promptDetachers.get(sessionId)?.();
	}

	private abortAfterWindow(sessionId: string): void {
		this.logger.log("session/cancel abort", { sessionId });
		const run = this.piSessions
			.abortSession(sessionId)
			.catch((error) => this.logger.error("Pi abort failed", error))
			.finally(() => {
				this.runningAborts.delete(sessionId);
			});
		this.runningAborts.set(sessionId, run);
	}

	private takePendingAbort(sessionId: string): boolean {
		if (!this.pendingAborts.has(sessionId)) return false;
		this.clearPendingAbort(sessionId);
		return true;
	}

	private clearPendingAbort(sessionId: string): void {
		const timer = this.pendingAborts.get(sessionId);
		if (!timer) return;
		clearTimeout(timer);
		this.pendingAborts.delete(sessionId);
	}

	private async holdForSubagents(
		sessionId: string,
		managed: ManagedPiSession,
		holdResolvers: Set<() => void>,
	): Promise<void> {
		if (this.cancelledPrompts.has(sessionId)) return;
		if (!this.subagentProgress.hasRunning(sessionId)) return;
		this.logger.log("session/prompt holding for subagents", { sessionId });
		while (
			!this.cancelledPrompts.has(sessionId) &&
			this.subagentProgress.hasRunning(sessionId)
		) {
			if (this.subagentHoldIsStale(sessionId, managed)) {
				this.logger.log("session/prompt hold went stale", { sessionId });
				return;
			}
			const released = await this.waitForHoldRelease(sessionId, holdResolvers);
			if (!released) continue;
			if (this.cancelledPrompts.has(sessionId)) {
				this.logger.log("session/prompt hold released by cancel", {
					sessionId,
				});
				return;
			}
			await waitForSubagentsToReport();
			await managed.session.waitForIdle();
			this.logger.log("session/prompt hold finished", { sessionId });
		}
	}

	private subagentHoldIsStale(
		sessionId: string,
		managed: ManagedPiSession,
	): boolean {
		if (managed.session.isStreaming) return false;
		return this.subagentProgress.msSinceProgress(sessionId) > SUBAGENT_STALE_MS;
	}

	private async waitForHoldRelease(
		sessionId: string,
		holdResolvers: Set<() => void>,
	): Promise<boolean> {
		let wake = () => {};
		const holdPromise = new Promise<boolean>((resolve) => {
			wake = () => resolve(true);
			holdResolvers.add(wake);
			this.addHold(sessionId, wake);
		});
		const released = await Promise.race([
			holdPromise,
			sleep(SUBAGENT_HOLD_RECHECK_MS).then(() => false),
		]);
		holdResolvers.delete(wake);
		this.removeHold(sessionId, wake);
		return released;
	}

	private addHold(sessionId: string, resolver: () => void): void {
		let resolvers = this.subagentHolds.get(sessionId);
		if (!resolvers) {
			resolvers = new Set();
			this.subagentHolds.set(sessionId, resolvers);
		}
		resolvers.add(resolver);
	}

	private removeHold(sessionId: string, resolver: () => void): void {
		const resolvers = this.subagentHolds.get(sessionId);
		if (!resolvers) return;
		resolvers.delete(resolver);
		if (resolvers.size === 0) this.subagentHolds.delete(sessionId);
	}

	private dropHoldResolvers(
		sessionId: string,
		resolvers: Iterable<() => void>,
	): void {
		for (const resolver of resolvers) this.removeHold(sessionId, resolver);
	}

	private releaseHolds(sessionId: string): void {
		const resolvers = this.subagentHolds.get(sessionId);
		if (!resolvers) return;
		this.subagentHolds.delete(sessionId);
		for (const resolver of resolvers) resolver();
	}

	async cancel(params: acp.CancelNotification): Promise<void> {
		const sessionId = params.sessionId;
		this.logger.log("session/cancel", { sessionId });
		this.cancelledPrompts.add(sessionId);
		if (this.subagentHolds.has(sessionId)) {
			this.logger.log("session/cancel released subagent hold", { sessionId });
			this.releaseHolds(sessionId);
		}
		const managed = this.piSessions.findSession(sessionId);
		if (!managed?.session.isStreaming) return;
		this.logger.log("session/cancel deferred for steering", {
			sessionId,
			windowMs: STEER_WINDOW_MS,
		});
		this.deferAbort(sessionId);
	}

	async closeSession(
		params: acp.CloseSessionRequest,
	): Promise<acp.CloseSessionResponse> {
		this.logger.log("session/close", { sessionId: params.sessionId });
		this.cancelledPrompts.add(params.sessionId);
		this.unsubscribeSession(params.sessionId);
		this.sessionModes.delete(params.sessionId);
		this.toolsBeforePlanMode.delete(params.sessionId);
		await this.piSessions.closeSession(params.sessionId);
		return {};
	}

	async dispose(): Promise<void> {
		for (const sessionId of [...this.sessionSubscriptions.keys()]) {
			this.unsubscribeSession(sessionId);
		}
		await this.piSessions.dispose();
	}

	private sendUpdate(notification: acp.SessionNotification): Promise<void> {
		this.logger.log(
			"ACP session/update",
			summarizeSessionNotification(notification),
		);
		if (!this.connection) return Promise.resolve();
		return this.connection.sessionUpdate(notification).catch((error) => {
			this.logger.error("Failed to send ACP session/update", error);
		});
	}

	private noteSubagentLaunch(
		sessionId: string,
		event: AgentSessionEvent,
	): void {
		if (event.type === "tool_execution_start" && event.toolName === "subagent") {
			this.subagentProgress.noteLaunch(sessionId, event.toolCallId, event.args);
		}
		if (event.type === "tool_execution_end" && event.toolName === "subagent") {
			this.subagentProgress.noteLaunchResult(
				sessionId,
				event.toolCallId,
				event.result,
			);
		}
	}

	private subscribeSession(managed: ManagedPiSession): void {
		const sessionId = managed.acpSessionId;
		const unsubscribe = managed.session.subscribe((event) => {
			this.noteSubagentLaunch(sessionId, event);
			for (const notification of piEventToAcpUpdates(
				sessionId,
				event,
				managed.cwd,
				(toolName) => managed.mcpManager?.canonicalToolName(toolName),
			)) {
				void this.sendUpdate(notification);
			}
			if (event.type === "turn_end" || event.type === "compaction_end") {
				this.sendUsage(managed);
			}
			if (event.type === "session_info_changed") {
				this.sendTitle(managed, managed.session.sessionName);
			}
		});
		this.sessionSubscriptions.set(sessionId, unsubscribe);
	}

	private sendUsage(managed: ManagedPiSession): void {
		const update = usageUpdate(managed.session);
		if (!update) return;
		void this.sendUpdate({ sessionId: managed.acpSessionId, update });
	}

	private sendAvailableCommands(managed: ManagedPiSession): void {
		if (!this.sessionSubscriptions.has(managed.acpSessionId)) return;
		void this.sendUpdate({
			sessionId: managed.acpSessionId,
			update: {
				sessionUpdate: "available_commands_update",
				availableCommands: availableCommands(managed.session),
			},
		});
	}

	private sendFirstTitle(managed: ManagedPiSession, promptText: string): void {
		if (this.titledSessions.has(managed.acpSessionId)) return;
		this.sendTitle(managed, sessionTitle(managed.session, promptText));
	}

	private sendTitle(managed: ManagedPiSession, title: string | undefined): void {
		const trimmed = title?.trim();
		if (!trimmed) return;
		this.titledSessions.add(managed.acpSessionId);
		void this.sendUpdate({
			sessionId: managed.acpSessionId,
			update: {
				sessionUpdate: "session_info_update",
				title: trimmed,
				updatedAt: new Date().toISOString(),
			},
		});
	}

	private unsubscribeSession(sessionId: string): void {
		this.cancelledPrompts.add(sessionId);
		this.clearPendingAbort(sessionId);
		this.releaseHolds(sessionId);
		this.subagentProgress.clear(sessionId);
		this.subagentFiles.clear(sessionId);
		this.titledSessions.delete(sessionId);
		const unsubscribe = this.sessionSubscriptions.get(sessionId);
		if (!unsubscribe) return;
		unsubscribe();
		this.sessionSubscriptions.delete(sessionId);
	}

	private async sendCurrentModeUpdate(
		sessionId: string,
		modeId: SessionModeId,
	): Promise<void> {
		if (!this.connection) return;
		await this.connection.sessionUpdate({
			sessionId,
			update: {
				sessionUpdate: "current_mode_update",
				currentModeId: modeId,
			},
		});
	}

	private activatePlanMode(sessionId: string): void {
		const managed = this.piSessions.getSession(sessionId);
		this.sessionModes.set(sessionId, "plan");
		this.enterPlanMode(managed);
	}

	private activateDefaultMode(sessionId: string): void {
		const managed = this.piSessions.getSession(sessionId);
		this.sessionModes.set(sessionId, "default");
		this.exitPlanMode(managed);
		void this.sendCurrentModeUpdate(sessionId, "default");
	}

	private enterPlanMode(managed: ManagedPiSession): void {
		if (!this.toolsBeforePlanMode.has(managed.acpSessionId)) {
			this.toolsBeforePlanMode.set(
				managed.acpSessionId,
				managed.session.getActiveToolNames(),
			);
		}
		managed.session.setActiveToolsByName(
			getPlanModeToolNames(managed.session.getActiveToolNames()),
		);
	}

	private exitPlanMode(managed: ManagedPiSession): void {
		const previousTools = this.toolsBeforePlanMode.get(managed.acpSessionId);
		if (previousTools) {
			managed.session.setActiveToolsByName(previousTools);
			this.toolsBeforePlanMode.delete(managed.acpSessionId);
		}
	}

	private async offerPlanForImplementation(
		sessionId: string,
		managed: ManagedPiSession,
		planText: string,
	): Promise<void> {
		const plan = extractPlan(planText);
		if (!plan) return;

		await this.sendUpdate({
			sessionId,
			update: {
				sessionUpdate: "plan",
				entries: plan.entries,
			},
		});

		const connection = this.requireConnection();
		const toolCallId = `pi-exit-plan-${Date.now()}`;
		this.logger.log("ACP session/request_permission", {
			sessionId,
			toolCallId,
			kind: "switch_mode",
			entryCount: plan.entries.length,
		});
		const response = await connection.requestPermission({
			sessionId,
			toolCall: {
				toolCallId,
				title: "Ready to implement?",
				kind: "switch_mode",
				status: "pending",
				content: [
					{
						type: "content",
						content: { type: "text", text: plan.markdown },
					},
				],
				rawInput: { plan: plan.markdown },
			},
			options: [
				{
					optionId: "default",
					name: "Yes, implement this plan",
					kind: "allow_once",
				},
				{
					optionId: "plan",
					name: "No, keep planning",
					kind: "reject_once",
				},
			],
		});

		const selectedMode =
			response.outcome.outcome === "selected"
				? response.outcome.optionId
				: undefined;
		if (selectedMode !== "default") return;

		this.sessionModes.set(sessionId, "default");
		this.exitPlanMode(managed);
		await this.sendUpdate({
			sessionId,
			update: {
				sessionUpdate: "current_mode_update",
				currentModeId: "default",
			},
		});
		await managed.session.prompt(createImplementationPrompt(plan.markdown), {
			source: "rpc",
		});
	}

	private requireConnection(): AcpClient {
		if (!this.connection)
			throw new Error("ACP connection has not been attached");
		return this.connection;
	}
}

function createSessionConfigOptions(
	currentModeId: SessionModeId,
): acp.SessionConfigOption[] {
	return [
		{
			id: "mode",
			name: "Mode",
			description: "Choose whether Pi should plan first or implement normally.",
			category: "mode",
			type: "select",
			currentValue: currentModeId,
			options: [
				{
					value: "default",
					name: "Code",
					description: "Implement changes with Pi's normal tool access.",
				},
				{
					value: "plan",
					name: "Plan",
					description:
						"Explore and create an implementation plan before editing.",
				},
			],
		},
	];
}

function createSessionModeState(
	currentModeId: SessionModeId,
): acp.SessionModeState {
	return {
		currentModeId,
		availableModes: [
			{
				id: "default",
				name: "Code",
				description: "Implement changes with Pi's normal tool access.",
			},
			{
				id: "plan",
				name: "Plan",
				description:
					"Explore and create an implementation plan before editing.",
			},
		],
	};
}

function normalizeSessionMode(modeId: acp.SessionModeId): SessionModeId {
	return modeId === "plan" ? "plan" : "default";
}

function detectPlanRequest(text: string): {
	isPlanRequest: boolean;
	text: string;
} {
	const trimmed = text.trimStart();
	const slashPlanMatch = trimmed.match(/^\/plan(?:\s+|$)/i);
	if (slashPlanMatch) {
		return {
			isPlanRequest: true,
			text: trimmed.slice(slashPlanMatch[0].length).trimStart() || text,
		};
	}
	return { isPlanRequest: false, text };
}

async function runPiTurn(
	managed: ManagedPiSession,
	text: string,
	images: ReturnType<typeof acpPromptToPiPrompt>["images"],
): Promise<void> {
	await managed.session.prompt(text, {
		images,
		source: "rpc",
		streamingBehavior: "steer",
	});
	await managed.session.waitForIdle();
}

function createPlanModePrompt(text: string): string {
	return `[PLAN MODE ACTIVE]
You are planning only. Do not make code changes or run commands that modify files, git state, dependencies, simulators, devices, or external systems.

Use read-only inspection tools to gather context. If you need to enter planning from normal mode, call EnterPlanMode first. When ready, call the ExitPlanMode tool with the complete Markdown implementation plan in its plan argument. Include a numbered list of concrete implementation steps. Do not print the final plan as ordinary text unless ExitPlanMode is unavailable. Do not start implementing until the user approves the plan.

User request:
${text}`;
}

function createImplementationPrompt(planMarkdown: string): string {
	return `The user approved this implementation plan. Exit plan mode and implement it now. Follow the steps in order, validate your work, and summarize what changed.

${planMarkdown}`;
}

function getPlanModeToolNames(activeToolNames: string[]): string[] {
	const allowedExact = new Set([
		"read",
		"grep",
		"find",
		"ls",
		"module_report",
		"read_symbol",
		"read_enclosing",
		"lsp_navigation",
		"lsp_diagnostics",
		"lens_diagnostics",
		"ast_grep_search",
		"ast_grep_outline",
		"ast_grep_dump",
		"ast_dump",
		"memory_search",
		"session_search",
		"web_search",
		"fetch_content",
		"get_search_content",
		"ask_user_question",
		"AskUserQuestion",
		"EnterPlanMode",
		"enter_plan_mode",
		"ExitPlanMode",
		"exit_plan_mode",
		"TodoWrite",
		"todo_write",
		"WebSearch",
		"web_search_alias",
	]);
	return activeToolNames.filter((toolName) => {
		if (allowedExact.has(toolName)) return true;
		const normalized = toolName.toLowerCase();
		if (
			/(write|edit|delete|remove|create|update|patch|apply|run|build|test|execute|terminal|bash|shell|git|install|deploy)/u.test(
				normalized,
			)
		) {
			return false;
		}
		return /(read|search|find|list|lookup|diagnostic|outline|symbol|hover|definition|reference|document|context)/u.test(
			normalized,
		);
	});
}

function assistantMessageText(message: unknown): string {
	const record = asRecord(message);
	const content = record.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.flatMap((item) => {
			const contentItem = asRecord(item);
			return contentItem.type === "text" && typeof contentItem.text === "string"
				? [contentItem.text]
				: [];
		})
		.join("\n");
}

interface ExtractedPlan {
	markdown: string;
	entries: acp.PlanEntry[];
}

function extractPlan(text: string): ExtractedPlan | undefined {
	const markdown = extractPlanMarkdown(text);
	const entries = extractPlanEntries(markdown);
	if (entries.length === 0) return undefined;
	return { markdown, entries };
}

function extractPlanMarkdown(text: string): string {
	const headingMatch = text.match(
		/(^|\n)(#{1,3}\s+)?(?:implementation\s+plan|plan)\s*:?\s*\n/i,
	);
	if (!headingMatch || headingMatch.index === undefined) return text.trim();
	return text.slice(headingMatch.index).trim();
}

function extractPlanEntries(markdown: string): acp.PlanEntry[] {
	const entries: acp.PlanEntry[] = [];
	for (const rawLine of markdown.split(/\r?\n/u)) {
		const line = rawLine.trim();
		const match = line.match(
			/^(?:[-*]\s+|\d+[.)]\s+)(?:\[[ xX-]\]\s*)?(.+?)\s*$/u,
		);
		if (!match?.[1]) continue;
		const content = cleanupPlanEntry(match[1]);
		if (!content || /^```/u.test(content)) continue;
		entries.push({
			content,
			priority: entries.length < 2 ? "high" : "medium",
			status: "pending",
		});
	}
	return entries.slice(0, 12);
}

function cleanupPlanEntry(value: string): string {
	return value
		.replace(/^\*\*(.+?)\*\*:?\s*/u, "$1: ")
		.replace(/\s+/gu, " ")
		.trim();
}

function asRecord(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null
		? (value as Record<string, unknown>)
		: {};
}

function summarizeMcpServers(
	mcpServers: acp.McpServer[],
): Array<Record<string, unknown>> {
	return mcpServers.map((server) => {
		const base = {
			name: server.name,
			type: "type" in server ? server.type : "stdio",
		};
		if ("command" in server) {
			return {
				...base,
				command: server.command,
				args: server.args,
				envNames: server.env.map((item) => item.name),
				xcodeEnv: Object.fromEntries(
					server.env
						.filter((item) => item.name.startsWith("MCP_XCODE_"))
						.map((item) => [item.name, item.value]),
				),
			};
		}
		if ("url" in server) return { ...base, url: server.url };
		return base;
	});
}

function summarizeSessionNotification(
	notification: acp.SessionNotification,
): Record<string, unknown> {
	const update = notification.update;
	const summary: Record<string, unknown> = {
		sessionId: notification.sessionId,
		sessionUpdate: update.sessionUpdate,
	};

	if ("messageId" in update) summary.messageId = update.messageId;
	if ("toolCallId" in update) summary.toolCallId = update.toolCallId;
	if ("title" in update) summary.title = update.title;
	if ("kind" in update) summary.kind = update.kind;
	if ("status" in update) summary.status = update.status;
	if ("content" in update)
		summary.content = summarizeUpdateContent(update.content);
	if ("locations" in update) summary.locations = update.locations;
	return summary;
}

function summarizeUpdateContent(content: unknown): unknown {
	if (Array.isArray(content)) {
		return content.map((item) => summarizeUpdateContent(item));
	}
	if (typeof content !== "object" || content === null) return content;
	const record = content as Record<string, unknown>;
	if (record.type === "text" && typeof record.text === "string") {
		return { ...record, text: truncate(record.text, 240) };
	}
	if (record.type === "content" && "content" in record) {
		return { ...record, content: summarizeUpdateContent(record.content) };
	}
	return record;
}

function createVisiblePiErrorUpdate(
	sessionId: string,
	text: string,
): acp.SessionNotification {
	return {
		sessionId,
		update: {
			sessionUpdate: "agent_message_chunk",
			messageId: `pi-error-${Date.now()}`,
			content: { type: "text", text },
		},
	};
}

function formatExtensionNotice(
	message: string,
	type: "info" | "warning" | "error" | undefined,
): string {
	if (type === "warning") return `\n\nWarning: ${message}`;
	if (type === "error") return `\n\nError: ${message}`;
	return `\n\n${message}`;
}

function formatVisiblePiError(
	managed: ManagedPiSession,
	message: string | undefined,
	debugLogPath: string,
): string {
	const provider = managed.session.model?.provider ?? "unknown-provider";
	const model = managed.session.model?.id ?? "unknown-model";
	return `Pi request failed using ${provider}/${model}:\n${message ?? "model request failed"}\n\nSee ${debugLogPath} for details.`;
}

function mapPiStopReason(
	stopReason: string | undefined,
): acp.PromptResponse["stopReason"] {
	switch (stopReason) {
		case "length":
			return "max_tokens";
		case "aborted":
			return "cancelled";
		case "stop":
		case "toolUse":
		case "error":
		case undefined:
			return "end_turn";
		default:
			return "end_turn";
	}
}

function waitForSubagentsToReport(): Promise<void> {
	return sleep(SUBAGENT_REPORT_GRACE_MS);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, ms).unref();
	});
}

function getPiStopReason(managed: ManagedPiSession): string | undefined {
	const lastMessage = managed.session.state.messages.at(-1);
	return lastMessage?.role === "assistant" ? lastMessage.stopReason : undefined;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function truncate(value: string, max: number): string {
	return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function runOutcome(state: unknown): SubagentRunOutcome {
	const status = toolStatusFor(typeof state === "string" ? state : "");
	return status === "in_progress" ? "running" : status;
}
