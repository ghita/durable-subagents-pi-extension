import { MemoryStorage } from "@earendil-works/pi-durable";
import type { ConversationId, EntryId } from "@earendil-works/pi-durable";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type { UsageRecord } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it, vi } from "vitest";
import { appendManagedModelUsage, managedUsageFromMessage } from "../src/usage-accounting.ts";

const storage = new MemoryStorage();
const conversationId = await storage.mintId<ConversationId>();

const [analystEntryId, reviewerEntryId] = await Promise.all([
	storage.mintId<EntryId>(),
	storage.mintId<EntryId>(),
]);

function sampleUsage(input: number): Usage {
	return {
		input,
		output: 3,
		cacheRead: 1,
		cacheWrite: 2,
		totalTokens: input + 6,
		cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
	};
}

function response(provider: string, model: string, usage: Usage): AssistantMessage {
	return { ...fauxAssistantMessage("completed response"), provider, model, usage };
}

function requiredUsageRecord(agentName: string, entryId: EntryId, provider: string, model: string, input: number) {
	const record = managedUsageFromMessage(agentName, conversationId, entryId, response(provider, model, sampleUsage(input)));

	if (record === undefined) {throw new Error(`Could not make a usage record for ${agentName}.`);}

	return record;
}

describe("managed-agent Pi usage accounting", () => {
	it("keeps independent agent and model response records", () => {
		const analyst = managedUsageFromMessage("analyst", conversationId, analystEntryId, response("provider-a", "model-a", sampleUsage(10)));
		const reviewer = managedUsageFromMessage("reviewer", conversationId, reviewerEntryId, response("provider-b", "model-b", sampleUsage(30)));

		expect(analyst).toMatchObject({
			agentName: "analyst",
			sourceId: `${conversationId}:${analystEntryId}`,
			provider: "provider-a",
			model: "model-a",
			usage: sampleUsage(10),
		});
		expect(reviewer).toMatchObject({
			agentName: "reviewer",
			provider: "provider-b",
			model: "model-b",
			usage: sampleUsage(30),
		});
	});

	it("reads existing usage notes once and deduplicates candidates within one batch", () => {
		const analyst = requiredUsageRecord("analyst", analystEntryId, "provider-a", "model-a", 10);
		const reviewer = requiredUsageRecord("reviewer", reviewerEntryId, "provider-b", "model-b", 20);

		const entries: Array<{ type: string; kind?: unknown; note?: string }> = [
			{ type: "usage", kind: "durable_subagent", note: `agent=analyst; source=${analyst.sourceId}` },
		];

		const getEntries = vi.fn(() => entries);

		const sessionManager = {
			getSessionFile: () => "/sessions/owner.jsonl",
			getEntries,
		};

		const appendUsage = vi.fn((record: UsageRecord) => {
			entries.push({ type: "usage", kind: record.kind, note: record.note });
		});

		expect(appendManagedModelUsage([analyst, analyst, reviewer, reviewer], "/sessions/owner.jsonl", sessionManager, appendUsage)).toBe(1);
		expect(getEntries).toHaveBeenCalledTimes(1);
		expect(appendUsage).toHaveBeenCalledTimes(1);
		expect(appendUsage).toHaveBeenCalledWith(expect.objectContaining({
			kind: "durable_subagent",
			provider: "provider-b",
			model: "model-b",
			note: `agent=reviewer; source=${reviewer.sourceId}`,
		}));
	});

	it("defers while another session is active, then appends once across duplicate delivery and resume", () => {
		const candidates = [
			requiredUsageRecord("analyst", analystEntryId, "provider-a", "model-a", 10),
			requiredUsageRecord("reviewer", reviewerEntryId, "provider-b", "model-b", 20),
		];

		const entries: Array<{ type: string; kind?: unknown; note?: string }> = [];

		const sessionManager = {
			activeFile: "/sessions/other.jsonl",
			getSessionFile() { return this.activeFile; },
			getEntries: () => entries,
		};

		const appendUsage = vi.fn((record: UsageRecord) => {
			entries.push({ type: "usage", kind: record.kind, note: record.note });
		});

		expect(appendManagedModelUsage(candidates, "/sessions/owner.jsonl", sessionManager, appendUsage)).toBe(0);
		expect(appendUsage).not.toHaveBeenCalled();

		// The child completed while the parent was elsewhere. Its owner is still identifiable and flushes on resume.
		sessionManager.activeFile = "/sessions/owner.jsonl";
		expect(appendManagedModelUsage(candidates, "/sessions/owner.jsonl", sessionManager, appendUsage)).toBe(2);
		expect(appendManagedModelUsage(candidates, "/sessions/owner.jsonl", sessionManager, appendUsage)).toBe(0);

		// Reopening the same session sees the persisted source notes and does not count the completed work twice.
		expect(appendManagedModelUsage(candidates, "/sessions/owner.jsonl", sessionManager, appendUsage)).toBe(0);
		expect(appendUsage).toHaveBeenCalledTimes(2);
		expect(appendUsage.mock.calls.map(([record]) => record)).toMatchObject([
			{ kind: "durable_subagent", provider: "provider-a", model: "model-a", note: expect.stringMatching(/^agent=analyst; source=/) },
			{ kind: "durable_subagent", provider: "provider-b", model: "model-b", note: expect.stringMatching(/^agent=reviewer; source=/) },
		]);
	});
});
