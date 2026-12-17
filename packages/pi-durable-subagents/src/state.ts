import { defineDoc } from '@earendil-works/pi-durable';
import type { ConversationId, EntryId, JsonObject, TaskId } from '@earendil-works/pi-durable';

/** Persisted registry entry and activity counters for one managed agent. */
export interface ManagedAgentRecord extends JsonObject {
	/** Durable child conversation containing the agent's history and usage. */
	conversationId: ConversationId;
	/** Number of task messages accepted for this agent. */
	incomingCount: number;
	/** Number of reports acknowledged by the host. */
	outgoingCount: number;
	/** Most recently accepted task text. */
	latestTask: string;
	/** Whether the agent has not yet received follow-up work. */
	fresh: boolean;
	/** Durable reporter task IDs created for this agent. */
	reporterTaskIds: Array<TaskId>;
	/** Stable identity of the current work period, or `null` when inactive. */
	workKey: string | null;
	/** Inclusive transcript replay boundary for the current work period. */
	workStart: EntryId | null;
	/** Reporter tasks in the current work period; `null` is reserved for legacy records. */
	workReporterTaskIds: Array<TaskId> | null;
}

/** Persisted report returned by a managed agent and awaiting or already recorded by the host. */
export interface ManagedReportRecord extends JsonObject {
	/** Stable report identifier, also used as the key in {@link ManagedAgentsState.reports}. */
	id: string;
	/** Name of the agent that produced the report. */
	agentName: string;
	/** Text extracted from the agent's final response. */
	text: string;
	/** Optional trace context propagated from the agent execution. */
	traceContext: Record<string, string> | null;
	/** Whether this request is private to workflow orchestration instead of ordinary host delivery. */
	requestOwner: "workflow" | null;
	/** Whether the host has recorded this report in its own session. */
	delivered: boolean;
}

/** Root-conversation document containing managed-agent records and their reports. */
export interface ManagedAgentsState extends JsonObject {
	/** Registry of agents keyed by managed-agent name. */
	agents: Record<string, ManagedAgentRecord>;
	/** Reports keyed by stable report ID. Delivered reports remain in this map. */
	reports: Record<string, ManagedReportRecord>;
	/** Workflow-private child conversations, recorded atomically with their creation. */
	workflowPrivateConversations: Array<ConversationId>;
}

/** Current schema version for {@link ManagedAgentsDoc}. */
export const MANAGED_AGENTS_DOCUMENT_VERSION = 2;

/** Durable document definition used to persist managed-agent state on the root conversation. */
export const ManagedAgentsDoc = defineDoc<ManagedAgentsState>({
	kind: "app.durable-subagents",
	version: MANAGED_AGENTS_DOCUMENT_VERSION,
	scope: "conversation" as const,
	history: "latest" as const,
	fork: "initial" as const,
	checkpointWhen: () => false,
	initial: () => ({ agents: {}, reports: {}, workflowPrivateConversations: [] }),
});
