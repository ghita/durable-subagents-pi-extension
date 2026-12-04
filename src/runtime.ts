import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TelemetryContext } from "@earendil-works/pi-telemetry";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { Harness } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { openManagedAgentRuntime, type ManagedAgentRuntime } from "pi-durable-subagents";
import { AgentService } from "./agent-service.ts";
import { ManagedAgentActivityFeed } from "./activity-feed.ts";
import { HcActivityObserver } from "./hc-activity-observer.ts";
import { HerdrAgentMonitor, herdrApiFromEnvironment } from "./herdr-monitor.ts";
import { SubagentsDoc } from "./agent-state.ts";
import { createPiModelBridge, modelReference } from "./model-bridge.ts";
import { loadPresetCatalog } from "./presets.ts";
import { requireSessionFile, resolveDurableDatabasePath } from "./storage-path.ts";
import { deliverPiReportWithTelemetry, hasPiReportEntry, type ReportEntryLike } from "./report-delivery.ts";
import { createOptInTelemetry, type OptInTelemetry } from "./telemetry.ts";

export { durableDatabasePath, requireSessionFile } from "./storage-path.ts";

export interface ManagedSessionRuntime {
	sessionFile: string;
	databasePath: string;
	service: AgentService;
	herdrMonitor?: HerdrAgentMonitor;
	activityFeed: ManagedAgentActivityFeed;
	hcObserver?: HcActivityObserver;
	telemetry?: TelemetryContext;
	reportDisplayError(error: unknown): void;
	/** Temporarily keep named-agent reports out of the main transcript while a workflow awaits them. */
	suppressReportDelivery(name: string): () => void;
	close(): Promise<void>;
}

function selectedModel(context: ExtensionContext) {
	const model = context.model;
	if (model === undefined) throw new Error("Pi has no selected model; select a model before spawning managed agents.");
	return modelReference(model);
}
function selectedThinking(pi: ExtensionAPI, context: ExtensionContext) {
	return (pi.getThinkingLevel() ?? context.thinkingLevel ?? "off") as import("@earendil-works/pi-ai").ModelThinkingLevel;
}

export async function openManagedSessionRuntime(
	pi: ExtensionAPI,
	context: ExtensionContext,
	paneLimit = 3,
): Promise<ManagedSessionRuntime> {
	const optInTelemetry: OptInTelemetry | undefined = createOptInTelemetry();
	let durable: ManagedAgentRuntime | undefined;
	let activityFeed: ManagedAgentActivityFeed | undefined;
	let hcObserver: HcActivityObserver | undefined;
	let herdrMonitor: HerdrAgentMonitor | undefined;
	let observation: { detach(): void } | undefined;
	let displayTimer: ReturnType<typeof setInterval> | undefined;
	let herdrFeedSubscription: ReturnType<ManagedAgentActivityFeed["subscribe"]> | undefined;
	try {
		const sessionFile = requireSessionFile(context.sessionManager.getSessionFile());
		const databasePath = await resolveDurableDatabasePath(sessionFile);
		const cwd = context.cwd;
		const presets = await loadPresetCatalog(getAgentDir());
		const parentModel = selectedModel(context);
		const parentThinking = selectedThinking(pi, context);
		const modelBridge = createPiModelBridge(context.modelRegistry);
		await mkdir(dirname(databasePath), { recursive: true });
		const storage = await openNodeSqliteStorage(databasePath);
		durable = await openManagedAgentRuntime({
			storage,
			models: modelBridge,
			rootAgent: { model: parentModel, thinkingLevel: parentThinking, extensions: [CodingTools] },
			env: (target) => new NodeExecutionEnv({ cwd: target.cwd ?? cwd }),
			...(optInTelemetry === undefined ? {} : { telemetry: optInTelemetry.context }),
			cwd,
		});
		const service = new AgentService({
			harness: durable.harness,
			root: durable.root,
			cwd,
			presets,
			modelRegistry: context.modelRegistry,
			parentModel,
			parentThinking,
			telemetry: optInTelemetry?.context,
			codemodeExtension: durable.extensions.codeMode,
		});
		await service.initialize();
		activityFeed = new ManagedAgentActivityFeed(durable.harness, service);
		try { await activityFeed!.start(); }
		catch (error) { console.error("[durable-subagents] Could not initialize the activity feed:", error); }
		hcObserver = await HcActivityObserver.attach(activityFeed!);

		let lastDisplayWarning = -Infinity;
		const reportDisplayError = (error: unknown): void => {
			if (Date.now() - lastDisplayWarning < 30_000) return;
			lastDisplayWarning = Date.now();
			const message = `Managed-agent display failed (agent work continues): ${error instanceof Error ? error.message : String(error)}`;
			try { if (context.hasUI) context.ui.notify(message, "warning"); else console.error(message); }
			catch { try { console.error(message); } catch { /* detached UI */ } }
		};
		const herdr = herdrApiFromEnvironment();
		herdrMonitor = herdr === undefined ? undefined : new HerdrAgentMonitor({
			api: herdr.api,
			currentPane: herdr.currentPane,
			cwd,
			harness: durable.harness,
			service,
			activityView: (name, conversationId) => activityFeed!.currentView(name, conversationId),
			paneLimit,
			onError: reportDisplayError,
		});
		herdrFeedSubscription = herdrMonitor === undefined ? undefined : activityFeed.subscribe((event) => {
			const monitor = herdrMonitor;
			if (monitor === undefined) return;
			monitor.applyActivity(event);
			void monitor.refresh().catch(reportDisplayError);
		});
		if (herdrMonitor !== undefined && herdrFeedSubscription !== undefined) {
			try { await herdrMonitor.applyActivity(herdrFeedSubscription.snapshot); await herdrMonitor.attachPersistedAgents(); }
			catch (error) { reportDisplayError(error); }
		}

		let drainTail: Promise<void> = Promise.resolve();
		let isClosed = false;
		let refreshInFlight: Promise<void> | undefined;
		const suppressedReportAgents = new Map<string, number>();
		const drainReports = (): void => {
			drainTail = drainTail.then(async () => {
				if (isClosed) return;
				const reports = await service.pendingReports();
				for (const report of reports) {
					if (suppressedReportAgents.has(report.agentName)) continue;
					await deliverPiReportWithTelemetry(report, optInTelemetry?.context, {
						getEntries: () => context.sessionManager.getEntries() as ReportEntryLike[],
						sendMessage: (message, options) => pi.sendMessage(message, options),
						waitForRecorded: async (reportId) => {
							while (!isClosed) {
								if (hasPiReportEntry(context.sessionManager.getEntries() as ReportEntryLike[], reportId)) return true;
								await new Promise((resolve) => setTimeout(resolve, 50));
							}
							return false;
						},
					}, (reportId) => service.markReportDelivered(reportId));
				}
			}).catch((error) => {
				if (!isClosed) context.ui.notify(`Managed-agent report delivery failed: ${error instanceof Error ? error.message : String(error)}`, "error");
			});
		};
		const refreshDisplay = (): void => {
			if (isClosed || herdrMonitor === undefined || refreshInFlight !== undefined) return;
			refreshInFlight = herdrMonitor.refresh().catch(reportDisplayError).finally(() => { refreshInFlight = undefined; });
		};
		const attachedObservation = await durable.harness.observeDoc(SubagentsDoc, durable.root.id, {
			advance: () => drainReports(), end: () => undefined,
		}, BACKGROUND_CONTEXT);
		if (attachedObservation === undefined) throw new Error("Unable to observe the managed-agent registry document.");
		observation = attachedObservation;
		displayTimer = herdrMonitor === undefined && hcObserver === undefined ? undefined : setInterval(() => {
			void activityFeed!.refresh(); refreshDisplay();
		}, 1_000);
		displayTimer?.unref();
		drainReports();

		return {
			sessionFile, databasePath, service, herdrMonitor, activityFeed: activityFeed!, hcObserver, telemetry: optInTelemetry?.context, reportDisplayError,
			suppressReportDelivery(name: string) {
				suppressedReportAgents.set(name, (suppressedReportAgents.get(name) ?? 0) + 1);
				let released = false;
				return () => {
					if (released) return;
					released = true;
					const remaining = (suppressedReportAgents.get(name) ?? 1) - 1;
					if (remaining === 0) suppressedReportAgents.delete(name);
					else suppressedReportAgents.set(name, remaining);
					drainReports();
				};
			},
			async close() {
				if (isClosed) return;
				isClosed = true;
				if (displayTimer !== undefined) clearInterval(displayTimer);
				attachedObservation.detach(); herdrFeedSubscription?.unsubscribe();
				await refreshInFlight;
				try { await hcObserver?.close(); } catch (error) { reportDisplayError(error); }
				try { await activityFeed!.close(); } catch (error) { reportDisplayError(error); }
				try { await herdrMonitor?.close(); } catch (error) { reportDisplayError(error); }
				await drainTail;
				try { await durable!.close(); } finally { await optInTelemetry?.close(); }
			},
		};
	} catch (error) {
		try { observation?.detach(); } catch { /* cleanup */ }
		try { await activityFeed?.close(); } catch { /* cleanup */ }
		try { await hcObserver?.close(); } catch { /* cleanup */ }
		try { await herdrMonitor?.close(); } catch { /* cleanup */ }
		if (displayTimer !== undefined) clearInterval(displayTimer);
		try { await durable?.close(); } catch { /* preserve initialization failure */ }
		try { await optInTelemetry?.close(); } catch { /* preserve initialization failure */ }
		throw error;
	}
}
