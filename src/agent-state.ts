import { defineDoc } from '@earendil-works/pi-durable';
import type { ConversationId, JsonObject } from '@earendil-works/pi-durable';
import { ManagedAgentsDoc } from '@ghita-m/pi-durable-subagents';
import type { ManagedAgentRecord, ManagedAgentsState, ManagedReportRecord } from '@ghita-m/pi-durable-subagents';

/** Compatibility aliases for the runtime-owned v2 document. */
export const SubagentsDoc = ManagedAgentsDoc;

export type SubagentsState = ManagedAgentsState;

export type { ManagedAgentRecord, ManagedReportRecord };

/** Pi/Herdr-owned observer and preset data is intentionally isolated from runtime execution state. */
export interface PiManagedAgentMetadata extends JsonObject {
	presetId: string | null;
	inheritModel: boolean;
	inheritThinking: boolean;
	herdrTarget: { tabId: string; paneId: string } | null;
	herdrOutputVersion: number | null;
	herdrDisplayedWorkKey: string | null;
	herdrDisplayedProjection: string | null;
}

export interface PiManagedAgentsState extends JsonObject {
	herdrPaneCreationPending: boolean | null;
	agents: Record<string, PiManagedAgentMetadata>;
	workflowPrivateConversationIds: Array<ConversationId>;
}

export const PiManagedAgentsDoc = defineDoc<PiManagedAgentsState>({
	kind: "app.durable-subagents-pi",
	version: 1,
	scope: "conversation" as const,
	history: "latest" as const,
	fork: "initial" as const,
	checkpointWhen: () => false,
	initial: () => ({ agents: {}, herdrPaneCreationPending: false, workflowPrivateConversationIds: [] }),
});
