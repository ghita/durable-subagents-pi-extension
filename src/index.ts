import { Type } from "typebox";
import { join } from "node:path";
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import type { AgentToolUpdateCallback, CustomMessageEntry, ExtensionContext, SessionEntry } from '@earendil-works/pi-coding-agent';
import type { ConversationId } from "@earendil-works/pi-durable";
import { AgentFooterController } from "./footer.ts";
import { getAgentCompletions } from "./autocomplete.ts";
import { parseAgentsCommand } from "./command-parser.ts";
import { describePresetsForAgent, formatAgentList, formatAgentSummary, formatHelp, formatPresets, formatStats } from "./format.ts";
import { collectSessionUsage, formatSessionUsage } from "./session-usage.ts";
import { modelReference } from "./model-bridge.ts";
import { installPackagedPresets, loadPackagedPresets, loadPresetCatalog } from "./presets.ts";
import { installPackagedWorkflows, loadPackagedWorkflows } from "./workflows/packaged.ts";
import { openManagedSessionRuntime, requireSessionFile } from './runtime.ts';
import type { ManagedSessionRuntime } from './runtime.ts';
import { durableDatabaseExists } from "./storage-path.ts";
import {
	getProjectWorkflowCompletions,
	handleProjectWorkflows,
	registerProjectWorkflowTool,
	runAvailableWorkflow,
	runWorkflowCommand,
	parseWorkflowRunArguments,
} from "./workflows/index.ts";
import { createDurableWorkflowBackend } from "./workflows/durable-adapter.ts";

export interface DurableSubagentsContext {
	mode: ExtensionContext["mode"];
	hasUI: boolean;
	ui: Pick<ExtensionContext["ui"], "notify" | "setFooter" | "setStatus"> & { confirm?(title: string, message: string): Promise<boolean> };
	cwd: string;
	sessionManager: Pick<ExtensionContext["sessionManager"], "getSessionFile" | "getCwd" | "getLeafId" | "getSessionName"> & {
		getEntries(): Array<SessionEntry>;
	};
	modelRegistry?: ExtensionContext["modelRegistry"];
	model: ExtensionContext["model"];
	thinkingLevel?: ExtensionContext["thinkingLevel"];
	getContextUsage: ExtensionContext["getContextUsage"];
}

export interface DurableSubagentsToolResult {
	content?: Array<{ type: "text"; text: string }>;
	details?: unknown;
	isError?: boolean;
}

export interface DurableSubagentsTool {
	name: string;
	label?: string;
	promptSnippet?: string;
	description: string;
	parameters: unknown;
	annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
	execute(toolCallId: string, args: { action: string; name?: string; presetId?: string; message?: string; args?: unknown }, signal: AbortSignal | undefined, onUpdate: AgentToolUpdateCallback | undefined, context: DurableSubagentsContext): Promise<DurableSubagentsToolResult>;
}

export interface DurableSubagentsPi {
	registerCommand(name: string, options: {
		description?: string;
		getArgumentCompletions?: (argumentPrefix: string) => Array<{ value: string; label: string }> | null | Promise<Array<{ value: string; label: string }> | null>;
		handler(args: string, context: DurableSubagentsContext): Promise<void>;
	}): void;
	registerTool(tool: DurableSubagentsTool): void;
	on(event: string, handler: (event: {
		type: string;
		reason?: string;
		model?: ExtensionContext["model"];
		level?: NonNullable<ExtensionContext["thinkingLevel"]>;
	}, context: DurableSubagentsContext) => Promise<void> | void): (() => void) | void;
	sendMessage<T = unknown>(message: Pick<CustomMessageEntry<T>, "customType" | "content" | "display" | "details">, options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" }): void;
	getThinkingLevel(): NonNullable<ExtensionContext["thinkingLevel"]>;
	getSettings?(): { skills?: ReadonlyArray<string>; durableSubagents?: unknown };
}


const SubagentParameters = Type.Object({
	action: Type.Union([
		Type.Literal("spawn", { description: "Start a named agent asynchronously. Returns an acknowledgment; its report is steered to the main agent at the next model-call boundary." }),
		Type.Literal("send", { description: "Submit a new task to an existing agent asynchronously. This does not fetch an existing report." }),
		Type.Literal("list", { description: "Return agent status snapshots only; does not include report text." }),
		Type.Literal("status", { description: "Return one agent's status snapshot only; idle does not mean its report is included here." }),
		Type.Literal("stop", { description: "Stop an agent's current work while retaining its conversation and history." }),
		Type.Literal("stop-all", { description: "Stop all currently active managed agents." }),
		Type.Literal("stats", { description: "Return cumulative named managed-agent and workflow-private usage and costs." }),
		Type.Literal("usage", { description: "Break down this Pi session's model usage by main agent, named agent, workflow-private agents, provider, and model." }),
	]),
	name: Type.Optional(Type.String({ description: "Meaningful agent name; required for send/status/stop and optional for spawn when presetId is supplied." })),
	presetId: Type.Optional(Type.String({ description: "Optional cached preset ID for spawn. If omitted, a matching preset name is selected automatically." })),
	message: Type.Optional(Type.String({ description: "Task for spawn or a new task/instruction for send. send creates new work; it is not a result lookup." })),
});

export interface DurableManagedSessionRuntime {
	sessionFile: string;
	service: Pick<ManagedSessionRuntime["service"], "list"> & Partial<Pick<ManagedSessionRuntime["service"], "footerSummaries" | "status" | "stats" | "stopAll" | "stop" | "send" | "spawn" | "updateInherited" | "spawnPrivate" | "cancelPrivate" | "waitForPrivateReport">>;
	herdrMonitor?: ManagedSessionRuntime["herdrMonitor"];
	reportDisplayError(error: Error): void;
	flushUsage?(): Promise<void>;
	subscribeUsageAppended?: ManagedSessionRuntime["subscribeUsageAppended"];
	close(): Promise<void>;
}

export interface DurableSubagentsDependencies {
	openManagedSessionRuntime: (pi: DurableSubagentsPi, context: DurableSubagentsContext, paneLimit?: number) => Promise<DurableManagedSessionRuntime>;
	durableDatabaseExists: typeof durableDatabaseExists;
}

const defaultDependencies: DurableSubagentsDependencies = {
	openManagedSessionRuntime,
	durableDatabaseExists,
};

let activeRuntime: DurableManagedSessionRuntime | undefined;
let activeFooter: { runtime: DurableManagedSessionRuntime; controller: AgentFooterController; unsubscribeUsageAppended?: () => void } | undefined;
let footerAlwaysOn = false;

// Runtime-only, deliberately outside individual managed-session runtimes.
let paneLimit = 3;
let runtimeEpoch = 0;
let runtimeTail: Promise<unknown> = Promise.resolve();
let propagation = Promise.resolve();

async function agentNames(): Promise<Array<string>> {
	if (activeRuntime === undefined) {return [];}

	try {
		return (await activeRuntime.service.list()).map((agent) => agent.name);
	} catch {
		return [];
	}
}

function stopFooter(): void {
	const footer = activeFooter;
	activeFooter = undefined;
	footer?.unsubscribeUsageAppended?.();
	footer?.controller.dispose();
}

function ensureFooter(context: DurableSubagentsContext, runtime: DurableManagedSessionRuntime): void {
	if (context.mode !== "tui") {
		if (activeFooter?.runtime === runtime) {stopFooter();}

		return;
	}

	if (activeFooter?.runtime === runtime) {
		activeFooter.controller.wake();

		return;
	}

	stopFooter();

	const footerContext = {
		mode: "tui" as const,
		ui: { setFooter: (value: Parameters<ExtensionContext["ui"]["setFooter"]>[0]) => context.ui.setFooter(value) },
		cwd: context.cwd,
		model: context.model,
		thinkingLevel: context.thinkingLevel,
		getContextUsage: () => context.getContextUsage(),
		sessionManager: {
			getCwd: () => context.sessionManager.getCwd(),
			getEntries: () => context.sessionManager.getEntries(),
			getLeafId: () => context.sessionManager.getLeafId(),
			getSessionName: () => context.sessionManager.getSessionName(),
		},
	};

	const controller = new AgentFooterController(footerContext, {
	footerSummaries: async (alwaysOn) => {
		if (runtime.service.footerSummaries === undefined) {return [];}

		try {return await runtime.service.footerSummaries(alwaysOn);} catch {return [];}
	},
}, footerAlwaysOn, () => undefined);

	activeFooter = {
		runtime,
		controller,
		unsubscribeUsageAppended: runtime.subscribeUsageAppended?.(() => controller.sessionUsageUpdated()),
	};
	controller.wake();
}

function serializeRuntime<T>(action: () => Promise<T>): Promise<T> {
	const next = runtimeTail.then(action);
	runtimeTail = next.catch(() => undefined);

	return next;
}

async function flushActiveRuntimeUsage(context: DurableSubagentsContext): Promise<void> {
	const sessionFile = context.sessionManager.getSessionFile();
	const runtime = activeRuntime;

	if (sessionFile === undefined || runtime?.sessionFile !== requireSessionFile(sessionFile)) {return;}

	await runtime.flushUsage?.();
}

async function getRuntime(
	pi: DurableSubagentsPi,
	context: DurableSubagentsContext,
	dependencies: DurableSubagentsDependencies,
): Promise<DurableManagedSessionRuntime> {
	const sessionFile = requireSessionFile(context.sessionManager.getSessionFile());
	const epoch = runtimeEpoch;

	return serializeRuntime(async () => {
		if (epoch !== runtimeEpoch) {throw new Error("Managed-agent session changed while opening its runtime.");}

		if (activeRuntime?.sessionFile !== sessionFile) {
			const previous = activeRuntime;
			activeRuntime = undefined;
			stopFooter();
			await previous?.close();

			if (epoch !== runtimeEpoch) {throw new Error("Managed-agent session changed while opening its runtime.");}

			const runtime = await dependencies.openManagedSessionRuntime(pi, context, paneLimit);

			if (epoch !== runtimeEpoch) {
				await runtime.close();
				throw new Error("Managed-agent session changed while opening its runtime.");
			}

			activeRuntime = runtime;
		}

		const runtime = activeRuntime;

		// The preference may have changed while opening, or startup/reload may
		// have reset it while a runtime was already present.
		if (runtime.herdrMonitor !== undefined && runtime.herdrMonitor.paneLimit !== paneLimit) {
			try { await runtime.herdrMonitor.setPaneLimit(paneLimit); }
			catch (error) { runtime.reportDisplayError(error instanceof Error ? error : new Error(String(error))); }
		}

		if (epoch !== runtimeEpoch) {throw new Error("Managed-agent session changed while opening its runtime.");}

		ensureFooter(context, runtime);

		return runtime;
	});
}

async function notifyCommand(context: DurableSubagentsContext, action: () => Promise<string>): Promise<void> {
	try {
		context.ui.notify(await action(), "info");
	} catch (error) {
		context.ui.notify(error instanceof Error ? error.message : String(error), "error");
	} finally {
		activeFooter?.controller.wake();
	}
}

const STATUS_SNAPSHOT_GUIDANCE =
	"Status snapshot only—not the agent's report. Idle means no work is active; a completed report may still be queued until the next model call. Messages in/out counts accepted instructions/reports recorded in Pi. Reports arrive separately as steering messages; do not poll status/list or send the task again to retrieve one.";

async function observeAgent(runtime: DurableManagedSessionRuntime, name: string, conversationId: ConversationId): Promise<void> {
	try {
		await runtime.herdrMonitor?.trackAgent(name, conversationId);
	} catch (error) {
		runtime.reportDisplayError(error instanceof Error ? error : new Error(String(error)));
	}
}

async function runToolAction(
	runtime: DurableManagedSessionRuntime,
	args: { action: string; name?: string; presetId?: string; message?: string },
): Promise<{ text: string; details?: unknown }> {

	const { service } = runtime;

	if (args.action === "list") {return { text: `${formatAgentList(await service.list())}\n\n${STATUS_SNAPSHOT_GUIDANCE}` };}

	if (args.action === "status") {
		if (service.status === undefined) {throw new Error("Managed-agent status is unavailable.");}

		const snapshot = args.name === undefined
			? formatAgentList(await service.list())
			: formatAgentSummary(await service.status?.(args.name));

		return { text: `${snapshot}\n\n${STATUS_SNAPSHOT_GUIDANCE}` };
	}

	if (args.action === "stats") {
		if (service.stats === undefined) {throw new Error("Managed-agent stats are unavailable.");}

		const stats = await service.stats();

		return { text: formatStats(stats.total, stats.rows) };
	}

	if (args.action === "stop-all") {
		if (service.stopAll === undefined) {throw new Error("Managed-agent stop-all is unavailable.");}

		const stopped = await service.stopAll();

		return { text: stopped.length === 0 ? "No active managed agents." : `Stopped: ${stopped.join(", ")}.` };
	}

	if (args.action === "stop") {
		if (service.stop === undefined) {throw new Error("Managed-agent stop is unavailable.");}

		if (args.name === undefined) {throw new Error("stop needs a managed agent name.");}

		await service.stop(args.name);

		return { text: `Stopped ${args.name}; its durable conversation and history are retained.` };
	}

	if (args.action === "spawn") {
		if (service.spawn === undefined) {throw new Error("Managed-agent spawn is unavailable.");}

		if (args.message === undefined || args.message.trim() === "") {throw new Error("spawn needs a task message.");}

		const result = await service.spawn(args.name, args.presetId, args.message);
		await observeAgent(runtime, result.name, result.conversationId);

		return {
			text: `Started ${result.name} asynchronously. This is an acknowledgment, not the result. Its report arrives separately as a Pi steering message; if the main agent is busy, it is delivered at the next model call after the current tool batch completes. Continue other work meanwhile; do not poll status/list or resend the task to retrieve the report.`,
			details: { name: result.name, conversationId: result.conversationId },
		};
	}

	if (args.action === "send") {
		if (service.send === undefined) {throw new Error("Managed-agent send is unavailable.");}

		if (args.name === undefined || args.message === undefined || args.message.trim() === "") {
			throw new Error("send needs an agent name and a non-empty message.");
		}

		const result = await service.send(args.name, args.message);
		await observeAgent(runtime, args.name, result.conversationId);

		return {
			text: `Submitted a new task to ${args.name} asynchronously. This is an acknowledgment, not the result; its report will arrive separately as a Pi steering message at the next model call. Sending again creates additional work and does not retrieve a pending report.`,
			details: { name: args.name, reporterTaskId: result.reporterTaskId },
		};
	}

	throw new Error(`Unknown subagent action "${args.action}".`);
}

export default async function durableSubagents(
	pi: DurableSubagentsPi,
	dependencies: DurableSubagentsDependencies = defaultDependencies,
): Promise<void> {
	const workflowAgentDirectory = getAgentDir();
	registerProjectWorkflowTool(pi, async (workflowName, args, signal, context) => {
		const runtime = await getRuntime(pi, context, dependencies);

		return runAvailableWorkflow({
			cwd: context.cwd,
			agentDirectory: workflowAgentDirectory,
			globalWorkflowDirectory: join(workflowAgentDirectory, "workflows"),
			host: { backend: createDurableWorkflowBackend(runtime.service) },
			workflowName,
			args: args === undefined ? {} : args,
			signal,
		});
	});
	// Loading at extension initialization makes the preset view stable until Pi reloads this extension.
	const agentDir = getAgentDir();
	const presetCatalog = await loadPresetCatalog(agentDir);
	const packagedPresets = await loadPackagedPresets();
	const packagedWorkflows = await loadPackagedWorkflows();
	const presetIds = [...presetCatalog.valid.keys()].sort((a, b) => a.localeCompare(b));
	const presetGuidance = describePresetsForAgent(presetCatalog);

	pi.registerCommand("agents", {
		description: `Manage persistent named background agents. ${presetGuidance}`,
		getArgumentCompletions: async (prefix) => {
			if (/^workflows(?:\s|$)/.test(prefix)) {return getProjectWorkflowCompletions(prefix);}

			if (/^herdr\s+panes\s/.test(prefix)) {
				const match = prefix.match(/^(herdr\s+panes\s+)(\d*)$/);

				if (match === null) {return null;}

				return ["0", "1", "2", "3", "4", "5"].flatMap((value) => value.startsWith(match[2])
					? [{ value: match[1] + value, label: value }]
					: []);
			}

			const names = await agentNames();
			const items = getAgentCompletions(prefix, presetIds, names);

			if (!/\s/.test(prefix) && "herdr".startsWith(prefix.toLowerCase())) {
				return [...(items ?? []), { value: "herdr", label: "herdr" }];
			}

			if (/^herdr\s+$/.test(prefix)) {return [{ value: `${prefix}panes`, label: "panes" }];}

			if (/^herdr\s+panes$/.test(prefix)) {return [{ value: "herdr panes", label: "panes" }];}

			return items;
		},
		handler: async (args, context) => {
			await notifyCommand(context, async () => {
				const command = parseAgentsCommand(args);

				if (command.action === "workflows") {
					const workflowArgs = command.args.trimStart();

					if (/^run(?:\s|$)/.test(workflowArgs)) {
						const runtime = await getRuntime(pi, context, dependencies);
						const rawArguments = workflowArgs.slice(3).trim();
						const { workflowName } = parseWorkflowRunArguments(rawArguments);
						const statusKey = "durable-subagents-workflow";
						const frames = ["|", "/", "-", "\\"];
						const startedAt = Date.now();
						let frame = 0;
						let statusReportingFailed = false;

						const reportProgress = () => {
							if (context.mode !== "tui" || statusReportingFailed) {return;}

							try {
								context.ui.setStatus(statusKey, `Workflow ${workflowName} ${frames[frame % frames.length]} ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
								frame += 1;
							} catch {
								statusReportingFailed = true;
							}
						};

						reportProgress();

						if (context.mode === "tui") {context.ui.notify(`Workflow "${workflowName}" started; progress is shown in the footer.`, "info");}

						const progressTimer = context.mode !== "tui" || statusReportingFailed ? undefined : setInterval(reportProgress, 200);

						try {
							return await runWorkflowCommand(rawArguments, context, workflowAgentDirectory, {
								backend: createDurableWorkflowBackend(runtime.service),
							});
						} finally {
							if (progressTimer !== undefined) {clearInterval(progressTimer);}

							if (context.mode === "tui" && !statusReportingFailed) {
								try {context.ui.setStatus(statusKey, undefined);}
								catch { /* Status cleanup must not change the workflow outcome. */ }
							}
						}
					}

					return handleProjectWorkflows(command.args, context, workflowAgentDirectory);
				}

				if (command.action === "help") {return `${formatHelp(presetCatalog)}
/agents herdr panes [K] - show or set the current tab's agent-display budget (default 3; 0 disables displays).`;}

				if (command.action === "presets") {return formatPresets(presetCatalog, packagedPresets);}

				if (command.action === "install") {
					const presetResult = await installPackagedPresets(agentDir, packagedPresets);
					const workflowResult = await installPackagedWorkflows(agentDir, packagedWorkflows);

					const presetMessage = [
						presetResult.installed.length === 0 ? "No new packaged presets installed." : `Installed packaged presets: ${presetResult.installed.join(", ")}.`,
						presetResult.updated.length === 0 ? "" : `Updated packaged presets: ${presetResult.updated.join(", ")}.`,
						presetResult.installed.length === 0 && presetResult.updated.length === 0 ? "" : "Run /reload before using the installed or updated presets.",
					].filter(Boolean).join(" ");

					const skippedPresets = presetResult.skipped.length === 0
						? ""
						: ` Skipped existing preset IDs without overwriting them: ${presetResult.skipped.join(", ")}.`;

					const workflowMessage = [
						workflowResult.installed.length === 0 ? "No new packaged workflows installed." : `Installed packaged workflows: ${workflowResult.installed.join(", ")}.`,
						workflowResult.updated.length === 0 ? "" : `Updated packaged workflows: ${workflowResult.updated.join(", ")}.`,
					].filter(Boolean).join(" ");

					const skippedWorkflows = workflowResult.skipped.length === 0
						? ""
						: ` Skipped existing workflow files: ${workflowResult.skipped.join(", ")}.`;

					return `${presetMessage}${skippedPresets} ${workflowMessage}${skippedWorkflows}`;
				}

				if (command.action === "herdr-panes") {
					if (command.limit !== undefined) {
						// Set before opening a runtime: K=0 must never transiently restore panes.
						paneLimit = command.limit;
						const runtime = await getRuntime(pi, context, dependencies);

						try {
							await runtime.herdrMonitor?.setPaneLimit(paneLimit);
						} catch (error) {
							runtime.reportDisplayError(error instanceof Error ? error : new Error(String(error)));

							return `Agent-display pane budget: ${paneLimit}. Display reconciliation failed; agent work continues and reconciliation will retry.`;
						}
					}

					return `Agent-display pane budget: ${paneLimit} for the current Herdr tab (0 disables displays). Runtime-only; resets to 3 on extension reload or Pi restart.`;
				}

				if (command.action === "footer") {
					footerAlwaysOn = command.alwaysOn;
					activeFooter?.controller.setAlwaysOn(footerAlwaysOn);

					if (context.mode === "tui") {await getRuntime(pi, context, dependencies);}

					return footerAlwaysOn
						? "Agent footer is always on, including when no agents are running."
						: "Agent footer now appears only during activity (and for the three-second hide delay).";
				}

				if (command.action === "usage") {
					await flushActiveRuntimeUsage(context);

					return formatSessionUsage(collectSessionUsage(context.sessionManager.getEntries()));
				}

				const runtime = await getRuntime(pi, context, dependencies);

				if (command.action === "list") {return formatAgentList(await runtime.service.list());}

				if (command.action === "status") {
					if (runtime.service.status === undefined) {throw new Error("Managed-agent status is unavailable.");}

					return formatAgentSummary(await runtime.service.status(command.name));
				}

				if (command.action === "stats") {
					if (runtime.service.stats === undefined) {throw new Error("Managed-agent stats are unavailable.");}

					const stats = await runtime.service.stats();

					return formatStats(stats.total, stats.rows);
				}

				if (command.action === "stop-all") {
					if (runtime.service.stopAll === undefined) {throw new Error("Managed-agent stop-all is unavailable.");}

					const stopped = await runtime.service.stopAll();

					return stopped.length === 0 ? "No active managed agents." : `Stopped: ${stopped.join(", ")}.`;
				}

				if (command.action === "stop") {
					if (runtime.service.stop === undefined) {throw new Error("Managed-agent stop is unavailable.");}

					await runtime.service.stop(command.name);

					return `Stopped ${command.name}; its durable conversation and history are retained.`;
				}

				if (command.action === "send") {
					if (runtime.service.send === undefined) {throw new Error("Managed-agent send is unavailable.");}

					const result = await runtime.service.send(command.name, command.message);
					await observeAgent(runtime, command.name, result.conversationId);

					return `Sent a steering instruction to ${command.name}.`;
				}

				if (command.action === "spawn") {
					if (runtime.service.spawn === undefined) {throw new Error("Managed-agent spawn is unavailable.");}

					const result = await runtime.service.spawn(command.name, command.presetId, command.message);
					await observeAgent(runtime, result.name, result.conversationId);

					return `Started ${result.name}; the agent is working independently and will report when finished.`;
				}

				throw new Error(`Unsupported /agents action "${command.action}".`);
			});
		},
	});

	pi.registerTool({
		name: "durable_subagent",
		label: "Durable Subagent",
		promptSnippet: "Manage persistent agents asynchronously. spawn/send return acknowledgments, not results; completed reports arrive separately as Pi steering messages at the next model-call boundary after current tool calls. list/status are status snapshots only, never report retrieval. Use usage for this session's main-agent, named managed-agent, and workflow-private token/cost breakdown. Idle means no active work, not necessarily that the report has been delivered. Do not poll or resend to fetch a report.",
		description:
			"Manage persistent named background agents. spawn and send are asynchronous: they acknowledge accepted work but do not return its answer. The completed answer is delivered separately as an extension-authored Pi steering message; if Pi is busy, it is queued for the next model call after current tool calls finish. list/status return state, usage, and message counts only—not report text. These management surfaces cover named agents only; workflow-private agents remain private. Idle means no work is active; it does not guarantee the report is already in the main transcript. Do not poll list/status or send the task again to retrieve an answer. Actions: spawn (name/presetId/message), send (name/message; creates new work), list, status (optionally name), stop, stop-all, stats, usage. Stats includes a grouped workflow-private total; usage includes workflow-private provider/model attribution. " +
			`Choose a relevant configured preset when useful. ${presetGuidance} If no preset applies, all durable-native coding tools are enabled.`,
		parameters: SubagentParameters,
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		execute: async (_toolCallId, args, _signal, _onUpdate, context: DurableSubagentsContext) => {
			try {
				let result: Awaited<ReturnType<typeof runToolAction>>;

				if (args.action === "usage") {
					await flushActiveRuntimeUsage(context);
					result = { text: formatSessionUsage(collectSessionUsage(context.sessionManager.getEntries())) };
				} else {
					result = await runToolAction(await getRuntime(pi, context, dependencies), args);
				}

				return {
					content: [{ type: "text" as const, text: result.text }],
					details: result.details ?? {},
				};
			} catch (error: unknown) {
				return {
					content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }],
					details: {},
					isError: true,
				};
			} finally {
				activeFooter?.controller.wake();
			}
		},
	});

	pi.on("session_start", async (event, context) => {
		if (event.reason === "reload" || event.reason === "startup") {paneLimit = 3;}

		const sessionFile = context.sessionManager.getSessionFile();

		if (sessionFile === undefined) {return;}

		try {
			// Opening Durable creates the SQLite file. Resume automatically only when
			// this transcript already has managed-agent state; first use stays lazy.
			if (!(await dependencies.durableDatabaseExists(sessionFile))) {
				// A session switch still retires the previous session's runtime even
				// when the new session has no sidecar to open.
				const targetSessionFile = requireSessionFile(sessionFile);
				await serializeRuntime(async () => {
					if (activeRuntime?.sessionFile === targetSessionFile) {return;}

					const previous = activeRuntime;
					activeRuntime = undefined;
					stopFooter();
					await previous?.close();
				});

				return;
			}

			await getRuntime(pi, context, dependencies);
		} catch (error) {
			context.ui.notify(error instanceof Error ? error.message : String(error), "error");
		}
	});

	pi.on("session_shutdown", async (_event, context) => {
		// Invalidate pending opens immediately, then wait for their cleanup before
		// closing the active runtime. A late open must never resurrect this session.
		runtimeEpoch += 1;
		await serializeRuntime(async () => {
			const previous = activeRuntime;
			activeRuntime = undefined;
			stopFooter();

			if (previous !== undefined) {
				try { await previous.close(); }
				catch (error) {
					context.ui.notify(`Durable subagent shutdown failed: ${error instanceof Error ? error.message : String(error)}`, "error");
				}
			}
		});
	});

	pi.on("model_select", async (event, context) => {
		const runtime = activeRuntime;

		if (runtime === undefined) {return;}

		if (event.model === undefined) {return;}

		const ref = modelReference(event.model);
		const thinking = (pi.getThinkingLevel() ?? context.thinkingLevel ?? "off");
		propagation = propagation
			.then(() => runtime.service.updateInherited?.(ref, thinking))
			.catch(async () => {
				context.ui.notify("Could not update inherited agent model.", "error");
			});
		await propagation;
	});

	pi.on("thinking_level_select", async (event, context) => {
		const runtime = activeRuntime;
		const model = context.model;

		if (runtime === undefined || model === undefined || event.level === undefined) {return;}

		const ref = modelReference(model);
		const thinking = event.level;
		propagation = propagation
			.then(() => runtime.service.updateInherited?.(ref, thinking))
			.catch(async () => {
				context.ui.notify("Could not update inherited agent thinking.", "error");
			});
		await propagation;
	});
}
