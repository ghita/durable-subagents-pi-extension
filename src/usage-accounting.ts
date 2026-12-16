import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AssistantEntry } from "@earendil-works/pi-durable";
import type { ConversationId, Cursor, EntryId, EntryRecord, Harness } from "@earendil-works/pi-durable";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type { UsageRecord } from "@earendil-works/pi-coding-agent";

export interface ManagedModelUsage {
	agentName: string;
	sourceId: string;
	provider: string;
	model: string;
	usage: Usage;
}

interface ManagedAgentReference {
	name: string;
	conversationId: ConversationId;
}

interface UsageEntryLike {
	type: string;
	kind?: unknown;
	note?: string;
}

interface OwningSessionManager {
	getSessionFile(): string | undefined;
	getEntries(): ReadonlyArray<UsageEntryLike>;
}

/** Parse one completed provider response, using its durable entry ID as a stable deduplication source. */
export function managedUsageFromMessage(
	agentName: string,
	conversationId: ConversationId,
	entryId: EntryId,
	message: AssistantMessage,
): ManagedModelUsage | undefined {
	if (message.provider.length === 0 || message.model.length === 0) {return undefined;}

	const model = message.responseModel !== undefined && message.responseModel.length > 0
		? message.responseModel
		: message.model;

	return {
		agentName,
		sourceId: `${conversationId}:${entryId}`,
		provider: message.provider,
		model,
		usage: message.usage,
	};
}

export function managedUsageFromEntry(agentName: string, conversationId: ConversationId, entry: EntryRecord): ManagedModelUsage | undefined {
	if (!AssistantEntry.is(entry)) {return undefined;}

	const message = entry.model?.[0];

	if (message?.role !== "assistant") {return undefined;}

	return managedUsageFromMessage(agentName, conversationId, entry.id, message);
}

/** Read actual assistant response usage from every managed child, retaining each response's model attribution. */
export async function collectManagedModelUsage(
	harness: Pick<Harness, "conversation">,
	agents: ReadonlyArray<ManagedAgentReference>,
): Promise<Array<ManagedModelUsage>> {
	const records: Array<ManagedModelUsage> = [];

	for (const agent of agents) {
		const conversation = await harness.conversation(agent.conversationId, BACKGROUND_CONTEXT);

		if (conversation === undefined) {continue;}

		let cursor: Cursor | undefined;

		do {
			const page = await conversation.entries({ order: "ascending" }, 256, cursor, BACKGROUND_CONTEXT);

			for (const entry of page.items) {
				const record = managedUsageFromEntry(agent.name, agent.conversationId, entry);

				if (record !== undefined) {records.push(record);}
			}

			cursor = page.next;
		} while (cursor !== undefined);
	}

	return records;
}

export function managedUsageNote(record: Pick<ManagedModelUsage, "agentName" | "sourceId">): string {
	return `agent=${record.agentName}; source=${record.sourceId}`;
}

/** Append only to the session that owns this runtime; an owner can safely retry after it becomes active again. */
export function appendManagedModelUsage(
	records: ReadonlyArray<ManagedModelUsage>,
	ownerSessionFile: string,
	sessionManager: OwningSessionManager,
	appendUsage: (record: UsageRecord) => void,
): number {
	if (sessionManager.getSessionFile() !== ownerSessionFile) {return 0;}

	const recordedNotes = sessionManager.getEntries().reduce((notes, entry) => {
		if (entry.type === "usage" && entry.kind === "durable_subagent" && entry.note !== undefined) {
			notes.add(entry.note);
		}

		return notes;
	}, new Set<string>());

	const pending = records.reduce<Array<{ record: ManagedModelUsage; note: string }>>((unique, record) => {
		const note = managedUsageNote(record);

		if (!recordedNotes.has(note)) {
			recordedNotes.add(note);
			unique.push({ record, note });
		}

		return unique;
	}, []);

	let appended = 0;

	for (const { record, note } of pending) {
		if (sessionManager.getSessionFile() !== ownerSessionFile) {break;}

		appendUsage({ kind: "durable_subagent", provider: record.provider, model: record.model, usage: record.usage, note });
		appended += 1;
	}

	return appended;
}
