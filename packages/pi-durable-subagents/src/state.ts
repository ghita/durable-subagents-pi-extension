import { defineDoc } from '@earendil-works/pi-durable';
import type { ConversationId, EntryId, JsonObject, TaskId } from '@earendil-works/pi-durable';

/** Persisted state owned exclusively by the managed-agent runtime. */
export interface ManagedAgentRecord extends JsonObject {
	conversationId: ConversationId;
	incomingCount: number;
	outgoingCount: number;
	latestTask: string;
	fresh: boolean;
	reporterTaskIds: Array<TaskId>;
	/** Stable identity and inclusive replay boundary for the current work period. */
	workKey: string | null;
	workStart: EntryId | null;
	/** All submissions in this period, including settled steers; absent on legacy records. */
	workReporterTaskIds: Array<TaskId> | null;
}

export interface ManagedReportRecord extends JsonObject {
	id: string;
	agentName: string;
	text: string;
	traceContext: Record<string, string> | null;
	delivered: boolean;
}

export interface ManagedAgentsState extends JsonObject {
	agents: Record<string, ManagedAgentRecord>;
	reports: Record<string, ManagedReportRecord>;
}

/** Version 2 deliberately has no migration from the legacy v1 document. */
export const MANAGED_AGENTS_DOCUMENT_VERSION = 2;

export const ManagedAgentsDoc = defineDoc<ManagedAgentsState>({
	kind: "app.durable-subagents",
	version: MANAGED_AGENTS_DOCUMENT_VERSION,
	scope: "conversation" as const,
	history: "latest" as const,
	fork: "initial" as const,
	checkpointWhen: () => false,
	initial: () => ({ agents: {}, reports: {} }),
});
