import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, withTelemetry } from "@earendil-works/chord/context";
import {
	AgentDoc, AssistantEntry, configure, LiveDoc, ToolResultEntry, UsageDoc,
	type AgentChange, type Conversation, type ConversationId, type Cursor, type EntryId,
	type Harness, type ModelRef, type TaskId, type Tx, type UsageState,
	type HarnessOptions,
} from "@earendil-works/pi-durable";
import type { Models, AssistantMessage, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { ManagedAgentsDoc, type ManagedAgentRecord, type ManagedAgentsState, type ManagedReportRecord } from "./state.ts";
import { AgentAnchor, AgentReporter } from "./tasks.ts";
import { uniqueAgentName, validateAgentName } from "./names.ts";
import { cappedContentAttributes, inTelemetrySpan } from "./telemetry.ts";

export interface AgentSummary {
	name: string;
	conversationId: ConversationId;
	active: boolean;
	incomingCount: number;
	outgoingCount: number;
	usage: UsageTotals;
}

export interface AgentFooterSummary extends AgentSummary {
	queued: boolean;
	modelLabel: string;
	thinkingLevel: ModelThinkingLevel;
	turns: number;
	toolUses: number;
	contextTokens: number | null;
	contextWindow: number | null;
	latestTask: string;
	fresh: boolean;
}

export interface UsageTotals { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: number }
export interface StatsRow { name: string; usage: UsageTotals }
export interface SpawnResult { name: string; conversationId: ConversationId; reporterTaskId: TaskId<null> }
export interface MessageResult { reporterTaskId: TaskId<null>; requestId: string; conversationId: ConversationId }
export interface ManagedAgentActivitySummary {
	name: string;
	conversationId: ConversationId;
	active: boolean;
	/** Durable acceptance order of this work period's first reporter, independent of registry order. */
	workOrder: number;
	workStart?: EntryId;
	workKey?: string;
}

export interface SpawnAgentRequest {
	name: string;
	message: string;
	/** Native Durable conversation configuration. Extra extensions must be registered at open and selected here. */
	config?: AgentChange;
	/** Additional instructions combined with the generic managed-agent identity instructions. */
	instructions?: string;
}

/** An accepted request returned by spawn() or send(), usable with waitForReport(). */
export type ManagedAgentRequest = SpawnResult | MessageResult;

export interface ManagedAgentServiceOptions {
	harness: Harness;
	root: Conversation;
	cwd?: string;
	models?: HarnessOptions["models"];
	telemetry?: HarnessOptions["telemetry"];
}

function emptyUsage(): UsageTotals { return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 }; }
function addUsage(totals: UsageTotals, usage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number; cost?: { total?: number } }): void {
	totals.input += usage.input ?? 0; totals.output += usage.output ?? 0; totals.cacheRead += usage.cacheRead ?? 0;
	totals.cacheWrite += usage.cacheWrite ?? 0; totals.totalTokens += usage.totalTokens ?? 0; totals.cost += usage.cost?.total ?? 0;
}
export function aggregateUsage(state: UsageState | undefined): UsageTotals {
	const totals = emptyUsage();
	if (state !== undefined) for (const usage of Object.values(state.models)) addUsage(totals, usage);
	return totals;
}
export function orderStatsRows(rows: readonly StatsRow[]): StatsRow[] {
	return [...rows].sort((a, b) => b.usage.cost - a.usage.cost || a.name.localeCompare(b.name));
}
function ensureStateShape(state: ManagedAgentsState): ManagedAgentsState { state.agents ??= {}; state.reports ??= {}; return state; }

/** Derive work-activity from live runs and durable submissions, not report-task liveness. */
async function refreshWork(tx: Tx, agent: ManagedAgentRecord): Promise<boolean> {
	const live = await tx.doc(LiveDoc, agent.conversationId);
	const legacy = agent.workReporterTaskIds == null;
	const requests = await Promise.all((agent.workReporterTaskIds ?? agent.reporterTaskIds ?? []).map(async (taskId) => {
		const task = await tx.task(taskId);
		const requestId = task?.input !== null && typeof task?.input === "object" && !Array.isArray(task.input)
			&& typeof task.input.requestId === "string" ? task.input.requestId : undefined;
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
		if (live.run?.first !== undefined) entries.push(live.run.first);
		agent.workStart = entries.sort((a, b) => a - b)[0] ?? null;
	} else {
		const entries = requests.flatMap(({ submission }) => submission?.entry === undefined ? [] : [submission.entry]);
		if (agent.workStart != null) entries.push(agent.workStart);
		if (live.run?.first !== undefined) entries.push(live.run.first);
		const workStart = entries.sort((a, b) => a - b)[0] ?? null;
		if (agent.workStart !== workStart) agent.workStart = workStart;
	}
	return active;
}

function nativeMessageFor(name: string, message: string): string {
	return `Task from the main agent (${name}):\n\n${message}\n\nComplete the task and return a useful report to the main agent.`;
}

const NON_EXECUTED_TOOL_DIAGNOSTICS = new Set(["aborted", "blocked", "invalid_arguments", "tool_unavailable"]);
const HISTORY_PAGE_SIZE = 256;
type AgentHistoryCounts = { lastEntryId?: EntryId; turns: number; toolUses: number; contextTokens: number | null };

export class ManagedAgentService {
	readonly harness: Harness;
	readonly root: Conversation;
	readonly cwd?: string;
	readonly #models?: HarnessOptions["models"];
	#telemetry?: HarnessOptions["telemetry"];
	#footerHistory = new Map<ConversationId, AgentHistoryCounts>();

	constructor(options: ManagedAgentServiceOptions) {
		this.harness = options.harness; this.root = options.root; this.cwd = options.cwd;
		this.#models = options.models; this.#telemetry = options.telemetry;
	}

	async #state(): Promise<ManagedAgentsState> {
		const snapshot = await this.harness.snapshot(ManagedAgentsDoc, this.root.id, BACKGROUND_CONTEXT);
		return { agents: { ...(snapshot?.agents ?? {}) }, reports: { ...(snapshot?.reports ?? {}) } };
	}

	async spawn(request: SpawnAgentRequest): Promise<SpawnResult> {
		if (request.message.trim() === "") throw new Error("spawn needs a non-empty task message.");
		const requestedName = validateAgentName(request.name);
		const config = request.config ?? {};
		const rootAgent = await this.root.agent(BACKGROUND_CONTEXT);
		const model = config.model === undefined ? rootAgent.model : config.model ?? undefined;
		if (model === undefined) throw new Error("Managed-agent spawn requires a Durable-native model reference; set config.model or configure a model on the root conversation.");
		const thinkingLevel = config.thinkingLevel === undefined ? rootAgent.thinkingLevel : config.thinkingLevel ?? rootAgent.thinkingLevel;
		const selectedExtensions = config.extensions === undefined ? [CodingTools] : config.extensions;
		const operationId = randomUUID();
		return inTelemetrySpan(this.#telemetry, {
			name: "durable_subagents.request",
			attributes: { "managed_agent.operation": "spawn", "managed_agent.name": requestedName,
				...cappedContentAttributes("managed_agent.task.text", request.message) },
		}, (span) => {
			const context = span === undefined ? BACKGROUND_CONTEXT : withTelemetry(span, BACKGROUND_CONTEXT);
			return this.root.commit(async (tx) => {
				const state = ensureStateShape(await tx.doc(ManagedAgentsDoc, this.root.id));
				const name = uniqueAgentName(requestedName, state.agents);
				const anchorTaskId = await tx.createTask(AgentAnchor, null, { ownership: { kind: "conversation" }, background: true });
				const child = await tx.createConversation({ ownership: { kind: "task", taskId: anchorTaskId } });
				const instructions = [config.instructions?.trim(), request.instructions?.trim(),
					`You are the managed agent named "${name}". Follow the task from the main agent and return a useful report.`]
					.filter((part): part is string => part !== undefined && part !== "").join("\n\n");
				await configure(tx, child.id, {
					...config,
					extensions: selectedExtensions,
					model,
					thinkingLevel,
					instructions,
					...(config.cwd === undefined && this.cwd !== undefined ? { cwd: this.cwd } : {}),
				});
				const reporterInput = { agentName: name, conversationId: child.id, message: nativeMessageFor(name, request.message),
					taskText: request.message, requestId: `managed-agent:${operationId}`, reportId: operationId };
				const reporterTaskId = await tx.createTask(AgentReporter, reporterInput, { ownership: { kind: "conversation" }, background: true });
				state.agents[name] = {
					conversationId: child.id, incomingCount: 1, outgoingCount: 0, latestTask: request.message, fresh: true,
					reporterTaskIds: [reporterTaskId], workReporterTaskIds: [reporterTaskId], workKey: operationId, workStart: null,
				};
				return { name, conversationId: child.id, reporterTaskId };
			}, context);
		});
	}

	async send(name: string, message: string): Promise<MessageResult> {
		const agentName = validateAgentName(name);
		if (message.trim() === "") throw new Error("Send needs a non-empty message.");
		const operationId = randomUUID();
		return inTelemetrySpan(this.#telemetry, {
			name: "durable_subagents.request",
			attributes: { "managed_agent.operation": "send", "managed_agent.name": agentName,
				...cappedContentAttributes("managed_agent.task.text", message) },
		}, (span) => {
			const context = span === undefined ? BACKGROUND_CONTEXT : withTelemetry(span, BACKGROUND_CONTEXT);
			return this.root.commit(async (tx) => {
				const state = ensureStateShape(await tx.doc(ManagedAgentsDoc, this.root.id));
				const agent = Object.hasOwn(state.agents, agentName) ? state.agents[agentName] : undefined;
				if (agent === undefined) throw new Error(`No managed agent named "${agentName}".`);
				if (!(await refreshWork(tx, agent))) { agent.workKey = operationId; agent.workStart = null; agent.workReporterTaskIds = []; }
				agent.incomingCount = (agent.incomingCount ?? 0) + 1; agent.latestTask = message; agent.fresh = false;
				agent.reporterTaskIds ??= [];
				const reporterTaskId = await tx.createTask(AgentReporter, {
					agentName, conversationId: agent.conversationId, message: nativeMessageFor(agentName, message), taskText: message,
					requestId: `managed-agent:${operationId}`, reportId: operationId,
				}, { ownership: { kind: "conversation" }, background: true });
				agent.reporterTaskIds.push(reporterTaskId); agent.workReporterTaskIds!.push(reporterTaskId);
				return { reporterTaskId, requestId: `managed-agent:${operationId}`, conversationId: agent.conversationId };
			}, context);
		});
	}

	/** Wait for the report produced by one accepted request. Aborted requests may finish without a report. */
	async waitForReport(request: ManagedAgentRequest): Promise<ManagedReportRecord | undefined> {
		const task = await this.harness.getTask(request.reporterTaskId, BACKGROUND_CONTEXT);
		const input = task?.input;
		const reportId = input !== null && typeof input === "object" && !Array.isArray(input)
			&& typeof input.reportId === "string" ? input.reportId : undefined;
		if (task === undefined || reportId === undefined) {
			throw new Error(`Task ${request.reporterTaskId} is not an accepted managed-agent request.`);
		}

		const settled = await this.harness.waitForTask(request.reporterTaskId, BACKGROUND_CONTEXT);
		const state = await this.#state();
		const report = Object.hasOwn(state.reports, reportId) ? state.reports[reportId] : undefined;
		if (report !== undefined) return report;

		const outcome = settled.state.outcome;
		if (outcome.status === "faulted" || outcome.status === "orphaned" || outcome.status === "failed") {
			const detail = outcome.status === "orphaned" ? outcome.reason : outcome.error.message;
			throw Object.assign(
				new Error(`Managed-agent reporter task ${request.reporterTaskId} ${outcome.status}: ${detail}`),
				{ code: "managed_agent_runtime_failure" },
			);
		}
		// An explicitly aborted reporter or a completed reporter with no answer is an ordinary no-report result.
		return undefined;
	}

	async list(): Promise<AgentSummary[]> {
		const state = await this.#state();
		const summaries: AgentSummary[] = [];
		for (const [name, agent] of Object.entries(state.agents)) {
			const live = await this.harness.snapshot(LiveDoc, agent.conversationId, BACKGROUND_CONTEXT);
			const usage = await this.harness.snapshot(UsageDoc, agent.conversationId, BACKGROUND_CONTEXT);
			summaries.push({ name, conversationId: agent.conversationId, active: live?.run !== undefined,
				incomingCount: agent.incomingCount ?? 0, outgoingCount: agent.outgoingCount ?? 0, usage: aggregateUsage(usage) });
		}
		return summaries.sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
	}

	async status(name: string): Promise<AgentSummary> {
		const agentName = validateAgentName(name);
		const found = (await this.list()).find((agent) => agent.name === agentName);
		if (found === undefined) throw new Error(`No managed agent named "${agentName}".`);
		return found;
	}

	async footerSummaries(includeIdle = false): Promise<AgentFooterSummary[]> {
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
			if (conversation === undefined) return undefined;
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
		if (models === undefined) throw new Error("The runtime was opened without a model catalog.");
		return typeof models === "function" ? models() : models;
	}

	async #hasPendingReporter(record: ManagedAgentRecord): Promise<boolean> {
		for (const taskId of record.reporterTaskIds ?? []) {
			const task = await this.harness.getTask(taskId, BACKGROUND_CONTEXT);
			if (task !== undefined && task.state.status !== "terminal") return true;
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
				if (firstPage && entry.id === lastEntryId) continue;
				if (AssistantEntry.is(entry)) {
					counts.turns++;
					const message = entry.model?.[0];
					if (isAssistantMessage(message)) counts.contextTokens = message.usage.input + message.usage.cacheRead + message.usage.cacheWrite;
				} else if (ToolResultEntry.is(entry)) {
					const message = entry.model?.[0];
					const didNotExecute = entry.data.diagnostics.some((diagnostic) => diagnostic.code !== undefined && NON_EXECUTED_TOOL_DIAGNOSTICS.has(diagnostic.code));
					if (message?.role === "toolResult" && !didNotExecute) counts.toolUses += 1 + (message.nestedCalls?.calls.length ?? 0);
				}
				counts.lastEntryId = entry.id;
			}
			firstPage = false; cursor = page.next;
		} while (cursor !== undefined);
		this.#footerHistory.set(conversationId, counts); return counts;
	}

	/** Generic activity state, independent of any integration observer. */
	async activityAgents(): Promise<ManagedAgentActivitySummary[]> {
		return this.root.commit(async (tx) => {
			const state = ensureStateShape(await tx.doc(ManagedAgentsDoc, this.root.id));
			const summaries: ManagedAgentActivitySummary[] = [];
			for (const [name, agent] of Object.entries(state.agents)) {
				const active = await refreshWork(tx, agent);
				summaries.push({ name, conversationId: agent.conversationId, active,
					workOrder: agent.workReporterTaskIds?.[0] ?? agent.reporterTaskIds?.at(-1) ?? agent.conversationId,
					...(agent.workStart == null ? {} : { workStart: agent.workStart }),
					...(agent.workKey == null ? {} : { workKey: agent.workKey }),
				});
			}
			return summaries;
		}, BACKGROUND_CONTEXT);
	}

	async stop(name: string): Promise<void> {
		const agentName = validateAgentName(name); const state = await this.#state();
		const agent = Object.hasOwn(state.agents, agentName) ? state.agents[agentName] : undefined;
		if (agent === undefined) throw new Error(`No managed agent named "${agentName}".`);
		for (const taskId of agent.reporterTaskIds ?? []) {
			const task = await this.harness.getTask(taskId, BACKGROUND_CONTEXT);
			if (task !== undefined && task.state.status !== "terminal") await this.harness.abortTask(taskId, BACKGROUND_CONTEXT);
		}
		const child = await this.harness.conversation(agent.conversationId, BACKGROUND_CONTEXT); await child?.abort(BACKGROUND_CONTEXT);
	}

	async stopAll(): Promise<string[]> {
		const state = await this.#state(); const active: string[] = [];
		for (const [name, agent] of Object.entries(state.agents)) {
			const live = await this.harness.snapshot(LiveDoc, agent.conversationId, BACKGROUND_CONTEXT);
			let hasPendingRequest = false;
			for (const taskId of agent.reporterTaskIds ?? []) {
				const task = await this.harness.getTask(taskId, BACKGROUND_CONTEXT);
				if (task !== undefined && task.state.status !== "terminal") { hasPendingRequest = true; break; }
			}
			if (live?.run !== undefined || hasPendingRequest) active.push(name);
		}
		for (const name of active) await this.stop(name);
		return active;
	}

	async markReportDelivered(reportId: string): Promise<void> {
		await this.root.commit(async (tx) => {
			const state = ensureStateShape(await tx.doc(ManagedAgentsDoc, this.root.id));
			const report = Object.hasOwn(state.reports, reportId) ? state.reports[reportId] : undefined;
			if (report === undefined || report.delivered === true) return;
			report.delivered = true;
			const agent = Object.hasOwn(state.agents, report.agentName) ? state.agents[report.agentName] : undefined;
			if (agent !== undefined) agent.outgoingCount = (agent.outgoingCount ?? 0) + 1;
		}, BACKGROUND_CONTEXT);
	}

	async pendingReports(): Promise<ManagedReportRecord[]> {
		const state = await this.#state(); return Object.values(state.reports).filter((report) => report.delivered !== true);
	}

	async stats(): Promise<{ total: UsageTotals; rows: StatsRow[] }> {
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
	return value !== null && typeof value === "object" && typeof (value as ManagedReportRecord).id === "string";
}
export function isAssistantMessage(value: unknown): value is AssistantMessage {
	return value !== null && typeof value === "object" && (value as AssistantMessage).role === "assistant";
}
