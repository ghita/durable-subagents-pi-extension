import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, withTelemetry } from "@earendil-works/chord/context";
import { AssistantEntry, configure, LiveDoc, ToolResultEntry, UsageDoc } from '@earendil-works/pi-durable';
import type { AgentChange, Conversation, ConversationId, Cursor, EntryId, Extension, Harness, JsonObject, Registry, TaskId, Tx, UsageState, HarnessOptions } from '@earendil-works/pi-durable';
import type { Models, AssistantMessage, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { ManagedAgentsDoc } from './state.ts';
import type { ManagedAgentRecord, ManagedAgentsState, ManagedReportRecord } from './state.ts';
import { AgentAnchor, AgentReporter } from "./tasks.ts";
import type { ReporterInput } from "./tasks.ts";
import { uniqueAgentName, validateAgentName } from "./names.ts";
import { createSubmissionExtension, copySubmissionSchema, missingSubmissionRegistration, releaseSubmissionRegistration, hasSubmissionRegistration, offerSubmissionTool, withSubmissionExtension, WorkflowSubmissionDoc, WORKFLOW_SUBMISSION_PREFIX } from "./submissions.ts";
import type { PrivateSubmissionOutcome } from "./submissions.ts";
import { cappedContentAttributes, inTelemetrySpan } from "./telemetry.ts";

/** Summary of a managed agent's current activity and cumulative usage. */
export interface AgentSummary {
	/** User-facing managed-agent name. */
	name: string;
	/** Durable conversation that stores this agent's conversation history. */
	conversationId: ConversationId;
	/** Whether the agent currently has an active model run. */
	active: boolean;
	/** Number of task messages accepted for this agent. */
	incomingCount: number;
	/** Number of reports recorded as delivered to the host. */
	outgoingCount: number;
	/** Cumulative model usage recorded for the agent's conversation. */
	usage: UsageTotals;
}

/** Agent summary augmented with the details used by the interactive footer. */
export interface AgentFooterSummary extends AgentSummary {
	/** Whether accepted work is queued but not currently running. */
	queued: boolean;
	/** Model identifier shown in the footer. */
	modelLabel: string;
	/** Configured model thinking level. */
	thinkingLevel: ModelThinkingLevel;
	/** Number of assistant turns observed in the conversation. */
	turns: number;
	/** Number of successfully executed tool calls, including nested calls. */
	toolUses: number;
	/** Estimated current context size, or `null` when unavailable. */
	contextTokens: number | null;
	/** Model context window size, or `null` when unavailable. */
	contextWindow: number | null;
	/** Most recently accepted task text. */
	latestTask: string;
	/** Whether this is the agent's first task. */
	fresh: boolean;
}

/** Aggregated token usage and cost for a managed agent or a group of agents. */
export interface UsageTotals {
	/** Input tokens. */
	input: number;
	/** Output tokens. */
	output: number;
	/** Cached input tokens read. */
	cacheRead: number;
	/** Tokens written to the prompt cache. */
	cacheWrite: number;
	/** Total tokens across usage categories. */
	totalTokens: number;
	/** Best available estimated or provider-reported cost. */
	cost: number;
}

/** Named usage row used by aggregate statistics. */
export interface StatsRow {
	/** Managed-agent name. */
	name: string;
	/** Usage totals for this agent. */
	usage: UsageTotals;
}

/** Aggregate and per-agent usage returned by {@link ManagedAgentService.stats}. */
export interface ManagedAgentStats {
	/** Combined usage across all managed agents. */
	total: UsageTotals;
	/** Per-agent usage rows, ordered by descending cost. */
	rows: Array<StatsRow>;
}

/** Acknowledgment returned after a new managed agent is created. */
export interface SpawnResult {
	/** Request-handle variant. */
	kind: "spawn";
	/** Assigned managed-agent name. */
	name: string;
	/** Durable child conversation ID. */
	conversationId: ConversationId;
	/** Background task ID responsible for running and reporting the initial request. */
	reporterTaskId: TaskId<null>;
}

/** Acknowledgment returned after work is submitted to an existing agent. */
export interface MessageResult {
	/** Request-handle variant. */
	kind: "message";
	/** Background task ID responsible for submitting and reporting this request. */
	reporterTaskId: TaskId<null>;
	/** Stable request identifier used to track this submission. */
	requestId: string;
	/** Durable child conversation receiving the message. */
	conversationId: ConversationId;
}

/** Current work-period activity for a managed agent, independent of a UI integration. */
export interface ManagedAgentActivitySummary {
	/** Managed-agent name. */
	name: string;
	/** Durable child conversation ID. */
	conversationId: ConversationId;
	/** Whether work is running or queued. */
	active: boolean;
	/** Durable acceptance order of this work period's first reporter, independent of registry order. */
	workOrder: number;
	/** First transcript entry associated with this work period, when available. */
	workStart?: EntryId;
	/** Stable identity for this work period, when available. */
	workKey?: string;
}

/** Input for creating a named managed agent and assigning its first task. */
export interface SpawnAgentRequest {
	/** Requested name; the runtime makes it unique if that name is already in use. */
	name: string;
	/** Non-empty task instruction sent to the new agent. */
	message: string;
	/** Native Durable conversation configuration. Extra extensions must be registered at open and selected here. */
	config?: AgentChange;
	/** Additional instructions combined with the generic managed-agent identity instructions. */
	instructions?: string;
}

/** A private one-shot request handle returned by spawnPrivate(). */
export interface PrivateAgentRequest {
	/** Request-handle variant. */
	kind: "private";
	/** Durable child conversation owned by this request, not by the managed-agent registry. */
	conversationId: ConversationId;
	/** Background task responsible for this private request. */
	reporterTaskId: TaskId<null>;
	/** Identifies request-scoped ownership and prevents host-chat report delivery. */
	requestOwner: "workflow";
}

/** Input for creating a private one-shot child conversation. */
export interface PrivateSpawnAgentRequest<TOutputSchema extends { readonly type: "object" } = { readonly type: "object" }> {
	/** Non-empty task instruction sent to the private agent. */
	message: string;
	/** Native Durable conversation configuration. Extra extensions must be registered at open and selected here. */
	config?: AgentChange;
	/** Object-root JSON Schema for the model's submission parameters, not part of the preset. */
	outputSchema?: TOutputSchema;
}

/** An accepted request returned by spawn(), spawnPrivate(), or send(), usable with waitForReport(). */
export type ManagedAgentRequest = SpawnResult | MessageResult | PrivateAgentRequest;

/** Result of waiting for a private request, tagged by its registered output mode. */
export type PrivateAgentWaitOutcome =
	| { kind: "report"; report: ManagedReportRecord }
	| { kind: "submission"; outcome: PrivateSubmissionOutcome }
	| { kind: "no_report" };

/** Dependencies and host-owned resources required by {@link ManagedAgentService}. */
export interface ManagedAgentServiceOptions {
	/** Durable harness that owns agent conversations and tasks. */
	harness: Harness;
	/** Root conversation under which managed-agent state is stored. */
	root: Conversation;
	/** Writable registry for request-specific extensions, supplied by openManagedAgentRuntime(). */
	registry?: Registry;
	/** Default working directory for child conversations. */
	cwd?: string;
	/** Optional Durable-native model catalog used for model metadata in summaries. */
	models?: HarnessOptions["models"];
	/** Optional host-owned telemetry context. */
	telemetry?: HarnessOptions["telemetry"];
}

function emptyUsage(): UsageTotals { return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 }; }

function addUsage(totals: UsageTotals, usage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number; cost?: { total?: number } }): void {
	totals.input += usage.input ?? 0; totals.output += usage.output ?? 0; totals.cacheRead += usage.cacheRead ?? 0;
	totals.cacheWrite += usage.cacheWrite ?? 0; totals.totalTokens += usage.totalTokens ?? 0; totals.cost += usage.cost?.total ?? 0;
}

/** Aggregate per-model usage into one total, treating a missing usage document as zero. */
export function aggregateUsage(state: UsageState | undefined): UsageTotals {
	const totals = emptyUsage();

	if (state !== undefined) {for (const usage of Object.values(state.models)) {addUsage(totals, usage);}}

	return totals;
}

/** Sort usage rows by descending cost, then alphabetically by agent name. */
export function orderStatsRows(rows: ReadonlyArray<StatsRow>): Array<StatsRow> {
	return [...rows].sort((a, b) => b.usage.cost - a.usage.cost || a.name.localeCompare(b.name));
}

function ensureStateContract(state: ManagedAgentsState): ManagedAgentsState {
	state.agents ??= {};
	state.reports ??= {};
	state.workflowPrivateConversations ??= [];

	return state;
}

function isRequestWithId(value: unknown): value is { requestId: string } {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		&& "requestId" in value && typeof value.requestId === "string";
}

function isReporterInput(value: unknown): value is { reportId: string } {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		&& "reportId" in value && typeof value.reportId === "string";
}

function isPrivateReporterInput(value: { reportId: string }): value is { reportId: string; requestOwner: "workflow"; conversationId: ConversationId } {
	return "requestOwner" in value && value.requestOwner === "workflow"
		&& "conversationId" in value && typeof value.conversationId === "number";
}

function isModelGetter(models: HarnessOptions["models"]): models is () => Models {
	return typeof models === "function";
}

/** Derive work-activity from live runs and durable submissions, not report-task liveness. */
async function refreshWork(tx: Tx, agent: ManagedAgentRecord): Promise<boolean> {
	const live = await tx.doc(LiveDoc, agent.conversationId);
	const legacy = agent.workReporterTaskIds === null || agent.workReporterTaskIds === undefined;

	const requests = await Promise.all((agent.workReporterTaskIds ?? agent.reporterTaskIds ?? []).map(async (taskId) => {
		const task = await tx.task(taskId);

		const requestId = isRequestWithId(task?.input) ? task.input.requestId : undefined;

		const submission = requestId === undefined ? undefined : await tx.submissionByRequest(agent.conversationId, requestId);

		const active = submission === undefined
			? task !== undefined && !task.abortRequested && task.state.status !== "terminal" && task.state.status !== "completing"
			: submission.status === "queued" || submission.status === "placed";

		return { taskId, submission, active };
	}));

	const active = live.run !== undefined || requests.some((request) => request.active);

	if (legacy) {
		const latest = requests.at(-1)?.submission;

		const relevant = active ? requests.filter((request) => request.active) : requests.filter(({ submission }) =>
			submission !== undefined && latest !== undefined && (submission.id === latest.id
				|| (latest.status === "done" && submission.status === "done" && submission.answer === latest.answer)),
		);

		agent.workReporterTaskIds = relevant.map(({ taskId }) => taskId);
		const identity = relevant[0]?.taskId ?? live.run?.first ?? live.run?.taskId;
		agent.workKey = identity === undefined ? null : `legacy:${identity}`;
		const entries = relevant.flatMap(({ submission }) => submission?.entry === undefined ? [] : [submission.entry]);

		if (live.run?.first !== undefined) {entries.push(live.run.first);}

		agent.workStart = entries.sort((a, b) => a - b)[0] ?? null;
	} else {
		const entries = requests.flatMap(({ submission }) => submission?.entry === undefined ? [] : [submission.entry]);

		if (agent.workStart !== null && agent.workStart !== undefined) {entries.push(agent.workStart);}

		if (live.run?.first !== undefined) {entries.push(live.run.first);}

		const workStart = entries.sort((a, b) => a - b)[0] ?? null;

		if (agent.workStart !== workStart) {agent.workStart = workStart;}
	}

	return active;
}

function nativeMessageFor(name: string, message: string): string {
	return `Task from the main agent (${name}):\n\n${message}\n\nComplete the task and return a useful report to the main agent.`;
}

const NON_EXECUTED_TOOL_DIAGNOSTICS = new Set(["aborted", "blocked", "invalid_arguments", "tool_unavailable"]);
const HISTORY_PAGE_SIZE = 256;

type AgentHistoryCounts = { lastEntryId?: EntryId; turns: number; toolUses: number; contextTokens: number | null };

/**
 * Host-independent API for creating and managing Durable-backed child agents.
 *
 * Create this service through {@link openManagedAgentRuntime} in normal usage so the Harness,
 * required extensions, and runtime-owned resources are initialized consistently.
 */
export class ManagedAgentService {
	/** Durable harness used to manage conversations, documents, and background tasks. */
	readonly harness: Harness;
	/** Root conversation that owns this service's managed-agent registry and reports. */
	readonly root: Conversation;
	/** Default working directory inherited by new child conversations. */
	readonly cwd?: string;
	readonly #registry?: Registry;
	readonly #models?: HarnessOptions["models"];
	#telemetry?: HarnessOptions["telemetry"];
	#footerHistory = new Map<ConversationId, AgentHistoryCounts>();

	/**
	 * Create a service around an existing Durable harness and root conversation.
	 * Prefer {@link openManagedAgentRuntime} when the service should own its Harness lifecycle and required extensions.
	 *
	 * @param options Harness, root conversation, and optional host configuration.
	 */
	constructor(options: ManagedAgentServiceOptions) {
		this.harness = options.harness; this.root = options.root; this.cwd = options.cwd;
		this.#registry = options.registry; this.#models = options.models; this.#telemetry = options.telemetry;
	}

	async #state(): Promise<ManagedAgentsState> {
		const snapshot = await this.harness.snapshot(ManagedAgentsDoc, this.root.id, BACKGROUND_CONTEXT);

		return {
			agents: { ...(snapshot?.agents ?? {}) },
			reports: { ...(snapshot?.reports ?? {}) },
			workflowPrivateConversations: [...(snapshot?.workflowPrivateConversations ?? [])],
		};
	}

	/**
	 * Create a named child conversation and start its first task asynchronously.
	 * The returned value acknowledges acceptance; the result arrives later as a pending report.
	 *
	 * @param request Agent name, task text, and optional Durable conversation settings.
	 * @returns The assigned name, child conversation ID, and reporter task ID.
	 * @throws If the task is empty, the requested name is invalid, or no Durable-native model is configured.
	 */
	async spawn(request: SpawnAgentRequest): Promise<SpawnResult> {
		return this.#spawn(request, false);
	}

	/**
	 * Create a private one-shot child conversation that is absent from ordinary managed-agent APIs.
	 * Use waitForReport() for either text or structured output. Neither reaches pendingReports().
	 */
	async spawnPrivate<TOutputSchema extends { readonly type: "object" }>(request: PrivateSpawnAgentRequest<TOutputSchema>): Promise<PrivateAgentRequest> {
		const spawned = await this.#spawn({ ...request, name: `workflow-${randomUUID()}` }, true, request.outputSchema === undefined ? undefined : copySubmissionSchema(request.outputSchema));

		return { kind: "private", conversationId: spawned.conversationId, reporterTaskId: spawned.reporterTaskId, requestOwner: "workflow" };
	}

	async #spawn(request: SpawnAgentRequest, privateRequest: boolean, outputSchema?: JsonObject): Promise<SpawnResult> {
		if (request.message.trim() === "") {throw new Error("spawn needs a non-empty task message.");}

		const requestedName = validateAgentName(request.name);
		const registry = this.#registry;

		if (outputSchema !== undefined && registry === undefined) {
			throw Object.assign(new Error("This managed-agent runtime does not support structured submissions."), { code: "workflow_structured_unsupported" });
		}

		const config = request.config ?? {};
		const rootAgent = await this.root.agent(BACKGROUND_CONTEXT);
		const model = config.model === undefined ? rootAgent.model : config.model ?? undefined;

		if (model === undefined) {throw new Error("Managed-agent spawn requires a Durable-native model reference; set config.model or configure a model on the root conversation.");}

		const thinkingLevel = config.thinkingLevel === undefined ? rootAgent.thinkingLevel : config.thinkingLevel ?? rootAgent.thinkingLevel;
		const selectedExtensions = config.extensions === undefined ? [CodingTools] : config.extensions;
		const operationId = randomUUID();

		return inTelemetrySpan(this.#telemetry, {
			name: "durable_subagents.request",
			attributes: { "managed_agent.operation": privateRequest ? "spawn_private" : "spawn", "managed_agent.name": requestedName,
				...cappedContentAttributes("managed_agent.task.text", request.message) },
		}, async (span) => {
			const context = span === undefined ? BACKGROUND_CONTEXT : withTelemetry(span, BACKGROUND_CONTEXT);
			let installed: Extension | undefined;
			const registration = outputSchema === undefined ? undefined : `${WORKFLOW_SUBMISSION_PREFIX}${operationId}`;

			let spawned: SpawnResult;

			try {
				spawned = await this.root.commit(async (tx) => {
					const state = ensureStateContract(await tx.doc(ManagedAgentsDoc, this.root.id));
					const name = privateRequest ? requestedName : uniqueAgentName(requestedName, new Set(Object.keys(state.agents)));
					const anchorTaskId = await tx.createTask(AgentAnchor, null, { ownership: { kind: "conversation" }, background: true });
					const child = await tx.createConversation({ ownership: { kind: "task", taskId: anchorTaskId } });

					const instructions = [config.instructions?.trim(), request.instructions?.trim(), registration === undefined
						? `You are the managed agent named "${name}". Follow the task from the main agent and return a useful report.`
						: "You are a private workflow subagent. Follow the assigned task."]
						.filter((part): part is string => part !== undefined && part !== "").join("\n\n");

					let childConfig: AgentChange = { ...config, extensions: selectedExtensions, model, thinkingLevel, instructions, cwd: config.cwd === undefined ? this.cwd : config.cwd };

					if (registration !== undefined && outputSchema !== undefined && registry !== undefined) {
						const submission = createSubmissionExtension(child.id, registration, outputSchema);
						childConfig = withSubmissionExtension(childConfig, submission);
						const requestState = await tx.doc(WorkflowSubmissionDoc, child.id);
						requestState.registration = registration;
						requestState.parameters = outputSchema;

						// Publish the definition before the commit can make the reporter runnable.
						registry.install(submission);
						installed = submission;
					}

					await configure(tx, child.id, childConfig);

					if (registration !== undefined) {await offerSubmissionTool(tx, child.id);}

					const reporterInput: ReporterInput = {
						agentName: name, conversationId: child.id, message: registration === undefined ? nativeMessageFor(name, request.message) : request.message,
						taskText: request.message, requestId: `managed-agent:${operationId}`, reportId: operationId,
					};

					if (privateRequest) {reporterInput.requestOwner = "workflow";}

					if (registration !== undefined) {reporterInput.submissionRegistration = registration;}

					const reporterTaskId = await tx.createTask(AgentReporter, reporterInput, { ownership: { kind: "conversation" }, background: true });

					if (privateRequest) {
						state.workflowPrivateConversations ??= [];

						if (!state.workflowPrivateConversations.includes(child.id)) {state.workflowPrivateConversations.push(child.id);}
					} else {
						state.agents[name] = {
							conversationId: child.id, incomingCount: 1, outgoingCount: 0, latestTask: request.message, fresh: true,
							reporterTaskIds: [reporterTaskId], workReporterTaskIds: [reporterTaskId], workKey: operationId, workStart: null,
						};
					}

					return { kind: "spawn", name, conversationId: child.id, reporterTaskId };
				}, context);
			} catch (error) {
				if (installed !== undefined) {registry?.uninstall(installed);}

				throw error;
			}

			if (installed !== undefined && registry !== undefined) {releaseSubmissionRegistration(this.harness, registry, installed, spawned.reporterTaskId);}

			return spawned;
		});
	}

	/**
	 * Submit another task to an existing agent without waiting for its answer.
	 * The result is made available later through {@link pendingReports}.
	 *
	 * @param name Name of the existing managed agent.
	 * @param message Non-empty task instruction.
	 * @returns An acknowledgment containing the request and reporter task IDs.
	 * @throws If the message is empty or no agent has the given name.
	 */
	async send(name: string, message: string): Promise<MessageResult> {
		const agentName = validateAgentName(name);

		if (message.trim() === "") {throw new Error("Send needs a non-empty message.");}

		const operationId = randomUUID();

		return inTelemetrySpan(this.#telemetry, {
			name: "durable_subagents.request",
			attributes: { "managed_agent.operation": "send", "managed_agent.name": agentName,
				...cappedContentAttributes("managed_agent.task.text", message) },
		}, (span) => {
			const context = span === undefined ? BACKGROUND_CONTEXT : withTelemetry(span, BACKGROUND_CONTEXT);

			return this.root.commit(async (tx) => {
				const state = ensureStateContract(await tx.doc(ManagedAgentsDoc, this.root.id));
				const agent = Object.hasOwn(state.agents, agentName) ? state.agents[agentName] : undefined;

				if (agent === undefined) {throw new Error(`No managed agent named "${agentName}".`);}

				if (!(await refreshWork(tx, agent))) { agent.workKey = operationId; agent.workStart = null; agent.workReporterTaskIds = []; }

				agent.workReporterTaskIds ??= [];

				agent.incomingCount = (agent.incomingCount ?? 0) + 1; agent.latestTask = message; agent.fresh = false;
				agent.reporterTaskIds ??= [];

				const reporterTaskId = await tx.createTask(AgentReporter, {
					agentName, conversationId: agent.conversationId, message: nativeMessageFor(agentName, message), taskText: message,
					requestId: `managed-agent:${operationId}`, reportId: operationId,
				}, { ownership: { kind: "conversation" }, background: true });

				agent.reporterTaskIds.push(reporterTaskId); agent.workReporterTaskIds.push(reporterTaskId);

				return { kind: "message", reporterTaskId, requestId: `managed-agent:${operationId}`, conversationId: agent.conversationId };
			}, context);
		});
	}

	/** Wait for the result produced by one accepted request. Aborted requests may finish without a result. */
	waitForReport(request: PrivateAgentRequest): Promise<PrivateAgentWaitOutcome>;
	waitForReport(request: SpawnResult | MessageResult): Promise<ManagedReportRecord | undefined>;
	waitForReport(request: ManagedAgentRequest): Promise<ManagedReportRecord | undefined | PrivateAgentWaitOutcome>;
	async waitForReport(request: ManagedAgentRequest): Promise<ManagedReportRecord | undefined | PrivateAgentWaitOutcome> {
		const task = await this.harness.getTask(request.reporterTaskId, BACKGROUND_CONTEXT);

		if (task === undefined || !isReporterInput(task.input)) {
			throw new Error(`Task ${request.reporterTaskId} is not an accepted managed-agent request.`);
		}

		const privateReporter = isPrivateReporterInput(task.input);
		const privateRequest = request.kind === "private";

		if (privateRequest !== privateReporter
			|| (privateRequest && (!isPrivateReporterInput(task.input) || task.input.conversationId !== request.conversationId))) {
			throw new Error(`Task ${request.reporterTaskId} is not an accepted managed-agent request.`);
		}

		if (privateRequest && task.kind !== AgentReporter.definition.name) {
			throw Object.assign(new Error(`Task ${request.reporterTaskId} is not a private workflow request.`), { code: "managed_agent_runtime_failure" });
		}

		if (privateRequest && hasSubmissionRegistration(task.input)) {
			const { state: { outcome } } = await this.harness.waitForTask(request.reporterTaskId, BACKGROUND_CONTEXT);

			if (outcome.status === "aborted") {throw new DOMException("The private workflow request was cancelled.", "AbortError");}

			if (outcome.status !== "completed") {
				const detail = outcome.status === "orphaned" ? outcome.reason : outcome.error.message;
				throw Object.assign(new Error(`Structured workflow reporter ${outcome.status}: ${detail}`), { code: "managed_agent_runtime_failure" });
			}

			const submission = await this.harness.snapshot(WorkflowSubmissionDoc, request.conversationId, BACKGROUND_CONTEXT);

			if (submission?.registration !== task.input.submissionRegistration || submission.result === null) {
				throw missingSubmissionRegistration(task.input.submissionRegistration);
			}

			return { kind: "submission", outcome: submission.result };
		}

		const settled = await this.harness.waitForTask(request.reporterTaskId, BACKGROUND_CONTEXT);
		const state = await this.#state();
		const report = Object.hasOwn(state.reports, task.input.reportId) ? state.reports[task.input.reportId] : undefined;

		if (report !== undefined) {return privateRequest ? { kind: "report", report } : report;}

		const outcome = settled.state.outcome;

		if (outcome.status === "faulted" || outcome.status === "orphaned" || outcome.status === "failed") {
			const detail = outcome.status === "orphaned" ? outcome.reason : outcome.error.message;
			throw Object.assign(new Error(`Managed-agent reporter task ${request.reporterTaskId} ${outcome.status}: ${detail}`), { code: "managed_agent_runtime_failure" });
		}

		return privateRequest ? { kind: "no_report" } : undefined;
	}

	/** List all managed agents with activity and cumulative usage summaries. */
	async list(): Promise<Array<AgentSummary>> {
		const state = await this.#state();
		const summaries: Array<AgentSummary> = [];

		for (const [name, agent] of Object.entries(state.agents)) {
			const live = await this.harness.snapshot(LiveDoc, agent.conversationId, BACKGROUND_CONTEXT);
			const usage = await this.harness.snapshot(UsageDoc, agent.conversationId, BACKGROUND_CONTEXT);
			summaries.push({ name, conversationId: agent.conversationId, active: live?.run !== undefined,
				incomingCount: agent.incomingCount ?? 0, outgoingCount: agent.outgoingCount ?? 0, usage: aggregateUsage(usage) });
		}

		return summaries.sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
	}

	/** Get one agent's summary by name. Throws if the name is not registered. */
	async status(name: string): Promise<AgentSummary> {
		const agentName = validateAgentName(name);
		const found = (await this.list()).find((agent) => agent.name === agentName);

		if (found === undefined) {throw new Error(`No managed agent named "${agentName}".`);}

		return found;
	}

	/**
	 * Return agent summaries enriched with turn, tool, model, and context details for a footer.
	 *
	 * @param includeIdle Include agents with no active or queued work.
	 */
	async footerSummaries(includeIdle = false): Promise<Array<AgentFooterSummary>> {
		const state = await this.#state();

		const records = (await Promise.all(Object.entries(state.agents).map(async ([name, record]) => {
			const active = (await this.harness.snapshot(LiveDoc, record.conversationId, BACKGROUND_CONTEXT))?.run !== undefined;
			const queued = !active && await this.#hasPendingReporter(record);

			return { name, record, active, queued };
		}))).filter(({ active, queued }) => includeIdle || active || queued);

		const summaries = await Promise.all(records.map(async ({ name, record, active, queued }) => {
			const [usageState, conversation] = await Promise.all([
				this.harness.snapshot(UsageDoc, record.conversationId, BACKGROUND_CONTEXT),
				this.harness.conversation(record.conversationId, BACKGROUND_CONTEXT),
			]);

			if (conversation === undefined) {return undefined;}

			const [agent, history] = await Promise.all([conversation.agent(BACKGROUND_CONTEXT), this.#historyCounts(conversation, record.conversationId)]);
			const model = agent.model === undefined ? undefined : this.#catalog().getModel(agent.model.provider, agent.model.modelId);

			return {
				name, conversationId: record.conversationId, active, queued,
				incomingCount: record.incomingCount ?? 0, outgoingCount: record.outgoingCount ?? 0, usage: aggregateUsage(usageState),
				modelLabel: agent.model?.modelId ?? "no-model", thinkingLevel: agent.thinkingLevel,
				turns: history.turns, toolUses: history.toolUses, contextTokens: history.contextTokens,
				contextWindow: model !== undefined && "contextWindow" in model ? model.contextWindow ?? null : null,
				latestTask: record.latestTask ?? "", fresh: record.fresh === true,
			};
		}));

		return summaries.filter((summary) => summary !== undefined).sort((a, b) => a.name.localeCompare(b.name));
	}

	#catalog(): Models {
		const models = this.#models;

		if (models === undefined) {throw new Error("The runtime was opened without a model catalog.");}

		return isModelGetter(models) ? models() : models;
	}

	async #hasPendingReporter(record: ManagedAgentRecord): Promise<boolean> {
		for (const taskId of record.reporterTaskIds ?? []) {
			const task = await this.harness.getTask(taskId, BACKGROUND_CONTEXT);

			if (task !== undefined && task.state.status !== "terminal") {return true;}
		}

		return false;
	}

	async #historyCounts(conversation: Conversation, conversationId: ConversationId): Promise<AgentHistoryCounts> {
		const counts = this.#footerHistory.get(conversationId) ?? { turns: 0, toolUses: 0, contextTokens: null };
		const lastEntryId = counts.lastEntryId;
		const query = lastEntryId === undefined ? { order: "ascending" as const } : { order: "ascending" as const, minEntryId: lastEntryId };
		let cursor: Cursor | undefined; let firstPage = true;

		do {
			const page = await conversation.entries(query, HISTORY_PAGE_SIZE, cursor, BACKGROUND_CONTEXT);

			for (const entry of page.items) {
				if (firstPage && entry.id === lastEntryId) {continue;}

				if (AssistantEntry.is(entry)) {
					counts.turns++;
					const message = entry.model?.[0];

					if (isAssistantMessage(message)) {counts.contextTokens = message.usage.input + message.usage.cacheRead + message.usage.cacheWrite;}
				} else if (ToolResultEntry.is(entry)) {
					const message = entry.model?.[0];
					const didNotExecute = entry.data.diagnostics.some((diagnostic) => diagnostic.code !== undefined && NON_EXECUTED_TOOL_DIAGNOSTICS.has(diagnostic.code));

					if (message?.role === "toolResult" && !didNotExecute) {counts.toolUses += 1 + (message.nestedCalls?.calls.length ?? 0);}
				}

				counts.lastEntryId = entry.id;
			}

			firstPage = false; cursor = page.next;
		} while (cursor !== undefined);

		this.#footerHistory.set(conversationId, counts);

 return counts;
	}

	/** Return generic work-period activity snapshots, independent of any UI integration observer. */
	async activityAgents(): Promise<Array<ManagedAgentActivitySummary>> {
		return this.root.commit(async (tx) => {
			const state = ensureStateContract(await tx.doc(ManagedAgentsDoc, this.root.id));
			const summaries: Array<ManagedAgentActivitySummary> = [];

			for (const [name, agent] of Object.entries(state.agents)) {
				const active = await refreshWork(tx, agent);

				const summary: ManagedAgentActivitySummary = { name, conversationId: agent.conversationId, active,
					workOrder: agent.workReporterTaskIds?.[0] ?? agent.reporterTaskIds?.at(-1) ?? agent.conversationId };

				if (agent.workStart !== null && agent.workStart !== undefined) {summary.workStart = agent.workStart;}

				if (agent.workKey !== null && agent.workKey !== undefined) {summary.workKey = agent.workKey;}

				summaries.push(summary);
			}

			return summaries;
		}, BACKGROUND_CONTEXT);
	}

	/** Cancel only the child conversation and reporter belonging to one private request. */
	async cancelPrivate(request: PrivateAgentRequest): Promise<void> {
		const task = await this.harness.getTask(request.reporterTaskId, BACKGROUND_CONTEXT);

		if (task === undefined || !isReporterInput(task.input) || !isPrivateReporterInput(task.input)
			|| task.input.conversationId !== request.conversationId) {
			throw new Error(`Task ${request.reporterTaskId} is not a private workflow request.`);
		}

		if (task.state.status !== "terminal") {
			await this.harness.abortTask(request.reporterTaskId, BACKGROUND_CONTEXT);
			await this.harness.waitForTask(request.reporterTaskId, BACKGROUND_CONTEXT);
		}

		const child = await this.harness.conversation(request.conversationId, BACKGROUND_CONTEXT);
		await child?.abort(BACKGROUND_CONTEXT);
	}

	/** Abort outstanding work and the child conversation for the named agent. */
	async stop(name: string): Promise<void> {
		const agentName = validateAgentName(name); const state = await this.#state();
		const agent = Object.hasOwn(state.agents, agentName) ? state.agents[agentName] : undefined;

		if (agent === undefined) {throw new Error(`No managed agent named "${agentName}".`);}

		for (const taskId of agent.reporterTaskIds ?? []) {
			const task = await this.harness.getTask(taskId, BACKGROUND_CONTEXT);

			if (task !== undefined && task.state.status !== "terminal") {await this.harness.abortTask(taskId, BACKGROUND_CONTEXT);}
		}

		const child = await this.harness.conversation(agent.conversationId, BACKGROUND_CONTEXT); await child?.abort(BACKGROUND_CONTEXT);
	}

	/** Stop every agent with active or queued work and return the names that were stopped. */
	async stopAll(): Promise<Array<string>> {
		const state = await this.#state(); const active: Array<string> = [];

		for (const [name, agent] of Object.entries(state.agents)) {
			const live = await this.harness.snapshot(LiveDoc, agent.conversationId, BACKGROUND_CONTEXT);
			let hasPendingRequest = false;

			for (const taskId of agent.reporterTaskIds ?? []) {
				const task = await this.harness.getTask(taskId, BACKGROUND_CONTEXT);

				if (task !== undefined && task.state.status !== "terminal") { hasPendingRequest = true; break; }
			}

			if (live?.run !== undefined || hasPendingRequest) {active.push(name);}
		}

		for (const name of active) {await this.stop(name);}

		return active;
	}

	/** Mark a pending report as delivered after the host has recorded it. */
	async markReportDelivered(reportId: string): Promise<void> {
		await this.root.commit(async (tx) => {
			const state = ensureStateContract(await tx.doc(ManagedAgentsDoc, this.root.id));
			const report = Object.hasOwn(state.reports, reportId) ? state.reports[reportId] : undefined;

			if (report === undefined || report.delivered === true) {return;}

			report.delivered = true;
			const agent = Object.hasOwn(state.agents, report.agentName) ? state.agents[report.agentName] : undefined;

			if (agent !== undefined) {agent.outgoingCount = (agent.outgoingCount ?? 0) + 1;}
		}, BACKGROUND_CONTEXT);
	}

	/** Return reports not yet acknowledged by the host. Acknowledgment does not delete report history. */
	async pendingReports(): Promise<Array<ManagedReportRecord>> {
		const state = await this.#state();

		return Object.values(state.reports).filter((report) => report.delivered !== true && report.requestOwner !== "workflow");
	}

	/** Return total managed-agent usage and per-agent rows, sorted by cost. */
	async stats(): Promise<ManagedAgentStats> {
		const agents = await this.list(); const rows = orderStatsRows(agents.map(({ name, usage }) => ({ name, usage })));
		const total = emptyUsage();

		for (const row of rows) {
			total.input += row.usage.input; total.output += row.usage.output; total.cacheRead += row.usage.cacheRead;
			total.cacheWrite += row.usage.cacheWrite; total.totalTokens += row.usage.totalTokens; total.cost += row.usage.cost;
		}

		return { total, rows };
	}

}

export function isManagedReport(value: unknown): value is ManagedReportRecord {
	return value !== null && typeof value === "object" && "id" in value && typeof value.id === "string";
}

export function isAssistantMessage(value: unknown): value is AssistantMessage {
	return value !== null && typeof value === "object" && "role" in value && value.role === "assistant";
}
