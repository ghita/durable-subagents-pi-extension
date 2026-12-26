import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { getAgentDir, loadSkills } from '@earendil-works/pi-coding-agent';
import type { CustomMessageEntry, ExtensionContext, UsageRecord } from '@earendil-works/pi-coding-agent';
import type { TelemetryContext } from "@earendil-works/pi-telemetry";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { createDurableToolsExtension } from "@ghita-m/pi-durable-tools";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { openManagedAgentRuntime } from '@ghita-m/pi-durable-subagents';
import type { ManagedAgentRuntime } from '@ghita-m/pi-durable-subagents';
import { AgentService } from "./agent-service.ts";
import { ToolRegistry } from "./tool-registry.ts";
import { ManagedAgentActivityFeed } from "./activity-feed.ts";
import { HcActivityObserver } from "./hc-activity-observer.ts";
import { HerdrAgentMonitor, herdrApiFromEnvironment } from "./herdr-monitor.ts";
import { SubagentsDoc } from "./agent-state.ts";
import { createPiModelBridge, modelReference } from "./model-bridge.ts";
import { loadPresetCatalog } from "./presets.ts";
import { requireSessionFile, resolveDurableDatabasePath } from "./storage-path.ts";
import { deliverPendingReports, deliverPiReportWithTelemetry, hasPiReportEntry } from './report-delivery.ts';
import { createOptInTelemetry } from './telemetry.ts';
import type { OptInTelemetry } from './telemetry.ts';
import { appendManagedModelUsage } from "./usage-accounting.ts";
import { createCoalescingDrain } from "./coalescing-drain.ts";
import { formatSkillCollisionWarnings } from "./skill-collisions.ts";
import { createManagedAgentToolsExtension, readManagedAgentExecutionPolicy } from "./managed-agent-policy.ts";

export { durableDatabasePath, requireSessionFile } from "./storage-path.ts";

export interface ManagedRuntimeContext {
	hasUI: boolean;
	ui: Pick<ExtensionContext["ui"], "notify">;
	cwd: string;
	sessionManager: Pick<ExtensionContext["sessionManager"], "getSessionFile" | "getEntries">;
	modelRegistry?: ExtensionContext["modelRegistry"];
	model: ExtensionContext["model"];
	thinkingLevel?: ExtensionContext["thinkingLevel"];
}

export interface ManagedRuntimePi {
	sendMessage<T = unknown>(message: Pick<CustomMessageEntry<T>, "customType" | "content" | "display" | "details">, options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" }): void;
	getThinkingLevel(): NonNullable<ExtensionContext["thinkingLevel"]>;
	getSettings?(): { skills?: ReadonlyArray<string>; durableSubagents?: unknown };
}

export interface ManagedSessionRuntime {
	sessionFile: string;
	databasePath: string;
	service: AgentService;
	herdrMonitor?: HerdrAgentMonitor;
	activityFeed?: ManagedAgentActivityFeed;
	hcObserver?: HcActivityObserver;
	telemetry?: TelemetryContext;
	reportDisplayError(error: Error): void;
	flushUsage?(): Promise<void>;
	subscribeUsageAppended?(listener: () => void): () => void;
	close(): Promise<void>;
}

function selectedModel(context: ManagedRuntimeContext) {
	const model = context.model;

	if (model === undefined) {throw new Error("Pi has no selected model; select a model before spawning managed agents.");}

	return modelReference(model);
}

function selectedThinking(pi: ManagedRuntimePi, context: ManagedRuntimeContext) {
	return (pi.getThinkingLevel() ?? context.thinkingLevel ?? "off");
}

/** Pi exposes appendUsage on its concrete SessionManager, but omits it from the extension's read-only sessionManager type. */
type UsageAppendableSessionManager = ManagedRuntimeContext["sessionManager"] & {
	appendUsage: (kind: UsageRecord["kind"], provider: UsageRecord["provider"], model: UsageRecord["model"], usage: UsageRecord["usage"], note?: string) => void;
};

function hasUsageAppender(sessionManager: ManagedRuntimeContext["sessionManager"]): sessionManager is UsageAppendableSessionManager {
	return "appendUsage" in sessionManager;
}

function appendSessionUsage(context: ManagedRuntimeContext, record: UsageRecord): void {
	const { sessionManager } = context;

	if (!hasUsageAppender(sessionManager)) {
		throw new Error("Pi's session manager does not support appending usage records.");
	}

	sessionManager.appendUsage(record.kind, record.provider, record.model, record.usage, record.note);
}

export async function openManagedSessionRuntime(
	pi: ManagedRuntimePi,
	context: ManagedRuntimeContext,
	paneLimit = 3,
): Promise<ManagedSessionRuntime> {
	const optInTelemetry: OptInTelemetry | undefined = createOptInTelemetry();
	let durable: ManagedAgentRuntime | undefined;
	let activityFeed: ManagedAgentActivityFeed | undefined;
	let hcObserver: HcActivityObserver | undefined;
	let herdrMonitor: HerdrAgentMonitor | undefined;
	let observation: { detach(): void } | undefined;
	let displayTimer: ReturnType<typeof setInterval> | undefined;
	let usageTimer: ReturnType<typeof setInterval> | undefined;
	let herdrFeedSubscription: ReturnType<ManagedAgentActivityFeed["subscribe"]> | undefined;

	try {
		const sessionFile = requireSessionFile(context.sessionManager.getSessionFile());
		const databasePath = await resolveDurableDatabasePath(sessionFile);
		const cwd = context.cwd;
		const agentDir = getAgentDir();
		const presets = await loadPresetCatalog(agentDir);
		const extensionSettings = pi.getSettings?.();
		const configuredSkillPaths = extensionSettings?.skills ?? [];
		const executionPolicy = readManagedAgentExecutionPolicy(extensionSettings);
		const managedAgentToolsExtension = createManagedAgentToolsExtension(executionPolicy);
		const skillLoad = loadSkills({ cwd, agentDir, skillPaths: [...configuredSkillPaths], includeDefaults: true });
		const skillConflictMessages = formatSkillCollisionWarnings(skillLoad.diagnostics);

		if (skillConflictMessages.length > 0) {
			const warning = skillConflictMessages.map((message) => `[durable-subagents] ${message}`).join("\n");

			try {
				if (context.hasUI) {context.ui.notify(warning, "warning");}
				else {process.stderr.write(`${warning}\n`);}
			} catch {
				try {process.stderr.write(`${warning}\n`);}
				catch { /* optional diagnostics must not block runtime startup */ }
			}
		}

		const skills = skillLoad.skills;
		const publicToolsExtension = createDurableToolsExtension({ tavilyApiKey: process.env.TAVILY_API_KEY });
		const parentModel = selectedModel(context);
		const parentThinking = selectedThinking(pi, context);

		if (context.modelRegistry === undefined) {throw new Error("Pi model registry is unavailable.");}

		const modelBridge = createPiModelBridge(context.modelRegistry);
		await mkdir(dirname(databasePath), { recursive: true });
		const storage = await openNodeSqliteStorage(databasePath);

		const runtimeOptions: Parameters<typeof openManagedAgentRuntime>[0] = {
			storage,
			models: modelBridge,
			rootAgent: { model: parentModel, thinkingLevel: parentThinking, extensions: [CodingTools] },
			extensions: [publicToolsExtension, managedAgentToolsExtension],
			env: (target) => new NodeExecutionEnv({ cwd: target.cwd ?? cwd }),
			cwd,
		};

		if (optInTelemetry !== undefined) {runtimeOptions.telemetry = optInTelemetry.context;}

		durable = await openManagedAgentRuntime(runtimeOptions);

		const managedDurable = durable;

		const service = new AgentService({
			harness: managedDurable.harness,
			root: managedDurable.root,
			runtimeService: managedDurable.service,
			cwd,
			presets,
			modelRegistry: context.modelRegistry,
			parentModel,
			parentThinking,
			telemetry: optInTelemetry?.context,
			codemodeExtension: managedDurable.extensions.codeMode,
			toolRegistry: new ToolRegistry([managedDurable.extensions.codingTools, ...managedDurable.extensions.additional]),
			skills,
			executionPolicy,
			managedAgentToolsExtension,
		});

		await service.initialize();
		activityFeed = new ManagedAgentActivityFeed(durable.harness, service);
		const managedActivityFeed = activityFeed;

		try { await managedActivityFeed.start(); }
		catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			process.stderr.write(`[durable-subagents] Could not initialize the activity feed: ${message}\n`);
		}

		hcObserver = await HcActivityObserver.attach(activityFeed);

		let lastDisplayWarning = -Infinity;

		const reportDisplayError = (error: Error): void => {
			if (Date.now() - lastDisplayWarning < 30_000) {return;}

			lastDisplayWarning = Date.now();
			const message = `Managed-agent display failed (agent work continues): ${error.message}`;

			try {
				if (context.hasUI) {context.ui.notify(message, "warning");}
				else {process.stderr.write(`${message}\n`);}
			}
			catch { process.stderr.write(`${message}\n`); }
		};

		const herdr = herdrApiFromEnvironment();
		herdrMonitor = herdr === undefined ? undefined : new HerdrAgentMonitor({
			api: herdr.api,
			currentPane: herdr.currentPane,
			cwd,
			harness: durable.harness,
			service,
			activityView: (name, conversationId) => managedActivityFeed.currentView(name, conversationId),
			paneLimit,
			onError: reportDisplayError,
		});
		herdrFeedSubscription = herdrMonitor === undefined ? undefined : activityFeed.subscribe((event) => {
			const monitor = herdrMonitor;

			if (monitor === undefined) {return;}

			monitor.applyActivity(event);
			void (async () => {
			try { await monitor.refresh(); }
			catch (error) { reportDisplayError(error instanceof Error ? error : new Error(String(error))); }
		})();
		});

		if (herdrMonitor !== undefined && herdrFeedSubscription !== undefined) {
			try { herdrMonitor.applyActivity(herdrFeedSubscription.snapshot); await herdrMonitor.attachPersistedAgents(); }
			catch (error) { reportDisplayError(error instanceof Error ? error : new Error(String(error))); }
		}

		let drainTail: Promise<void> = Promise.resolve();
		let isClosing = false;
		let isClosed = false;
		let refreshInFlight: Promise<void> | undefined;
		const usageAppendedListeners = new Set<() => void>();

		const drainUsage = createCoalescingDrain(async () => {
			try {
				if (isClosed) {return;}

				const usageRecords = await service.completedModelUsage();
				const appended = appendManagedModelUsage(usageRecords, sessionFile, context.sessionManager, (record) => appendSessionUsage(context, record));

				if (appended > 0) {
					for (const listener of usageAppendedListeners) {
						try { listener(); }
						catch (error) { reportDisplayError(error instanceof Error ? error : new Error(String(error))); }
					}
				}
			} catch (error) {
				if (!isClosed) {reportDisplayError(new Error(`Could not record agent usage: ${error instanceof Error ? error.message : String(error)}`));}
			}
		});

		const drainReports = (): void => {
			const previous = drainTail;

			drainTail = (async () => {
				try {
					await previous;

					if (isClosing || isClosed) {return;}

					await drainUsage();

					if (isClosing || isClosed) {return;}

					await deliverPendingReports(
						() => service.pendingReports(),
						async (report) => {
							await deliverPiReportWithTelemetry(report, optInTelemetry?.context, {
								getEntries: () => context.sessionManager.getEntries(),
								sendMessage: (message, options) => pi.sendMessage(message, options),
								waitForRecorded: async (reportId) => {
									while (!isClosing && !isClosed) {
										if (hasPiReportEntry(context.sessionManager.getEntries(), reportId)) {return true;}

										await new Promise<void>((resolve) => { setTimeout(resolve, 50); });
									}

									return false;
								},
							}, (reportId) => service.markReportDelivered(reportId));
						},
					);
				} catch (error) {
					if (!isClosed) {context.ui.notify(`Managed-agent report delivery failed: ${error instanceof Error ? error.message : String(error)}`, "error");}
				}
			})();
		};

		const refreshDisplay = (): void => {
			if (isClosing || isClosed || herdrMonitor === undefined || refreshInFlight !== undefined) {return;}

			refreshInFlight = (async () => {
				try { await herdrMonitor.refresh(); }
				catch (error) { reportDisplayError(error instanceof Error ? error : new Error(String(error))); }
			})().finally(() => { refreshInFlight = undefined; });
		};

		const attachedObservation = await durable.harness.observeDoc(SubagentsDoc, durable.root.id, {
			advance: () => drainReports(), end: () => undefined,
		}, BACKGROUND_CONTEXT);

		if (attachedObservation === undefined) {throw new Error("Unable to observe the managed-agent registry document.");}

		observation = attachedObservation;
		displayTimer = herdrMonitor === undefined && hcObserver === undefined ? undefined : setInterval(() => {
			void managedActivityFeed.refresh(); refreshDisplay();
		}, 1000);
		displayTimer?.unref();
		usageTimer = setInterval(() => { void drainUsage(); }, 1000);
		usageTimer.unref();
		drainReports();

		return {
			sessionFile, databasePath, service, herdrMonitor, activityFeed: managedActivityFeed, hcObserver, telemetry: optInTelemetry?.context, reportDisplayError,
			flushUsage: drainUsage,
			subscribeUsageAppended(listener) {
				if (isClosing || isClosed) {return () => undefined;}

				usageAppendedListeners.add(listener);

				return () => { usageAppendedListeners.delete(listener); };
			},
			async close() {
				if (isClosing || isClosed) {return;}

				isClosing = true;

				if (displayTimer !== undefined) {clearInterval(displayTimer);}

				if (usageTimer !== undefined) {clearInterval(usageTimer);}

				attachedObservation.detach(); herdrFeedSubscription?.unsubscribe();
				await refreshInFlight;

				try { await hcObserver?.close(); } catch (error) { reportDisplayError(error instanceof Error ? error : new Error(String(error))); }

				try { await managedActivityFeed.close(); } catch (error) { reportDisplayError(error instanceof Error ? error : new Error(String(error))); }

				try { await herdrMonitor?.close(); } catch (error) { reportDisplayError(error instanceof Error ? error : new Error(String(error))); }

				await drainTail;
				await drainUsage();
				// If the first call joined a scan already in flight at shutdown, run once more
				// after it settles so responses committed during that scan are included.
				await drainUsage();
				isClosed = true;
				isClosing = false;
				usageAppendedListeners.clear();

				try { await managedDurable.close(); } finally { await optInTelemetry?.close(); }
			},
		};
	} catch (error) {
		try { observation?.detach(); } catch { /* cleanup */ }

		try { await activityFeed?.close(); } catch { /* cleanup */ }

		try { await hcObserver?.close(); } catch { /* cleanup */ }

		try { await herdrMonitor?.close(); } catch { /* cleanup */ }

		if (displayTimer !== undefined) {clearInterval(displayTimer);}

		if (usageTimer !== undefined) {clearInterval(usageTimer);}

		try { await durable?.close(); } catch { /* preserve initialization failure */ }

		try { await optInTelemetry?.close(); } catch { /* preserve initialization failure */ }

		throw error;
	}
}
