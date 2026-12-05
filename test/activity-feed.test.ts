import { describe, expect, it, vi } from "vitest";
import { ManagedAgentActivityFeed } from '../src/activity-feed.ts';
import type { ActivityEvent, ActivityFeedService } from '../src/activity-feed.ts';
import type { ConversationView, EntryId, ConversationId, EntryRecord, Cursor } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import type { WatchCall } from "@earendil-works/chord/watch";

type ActivitySummaryFixture = Awaited<ReturnType<ActivityFeedService["activityAgents"]>>[number];

const storage = new MemoryStorage();
const conversationIdOne = await storage.mintId<ConversationId>();
const conversationIdTwo = await storage.mintId<ConversationId>();
const entryIds = await Promise.all(Array.from({ length: 404 }, () => storage.mintId<EntryId>()));
const entryOne = entryIds[0];
const entryTwo = entryIds[1];
const entryThree = entryIds[2];
const entryFour = entryIds[3];

function user(id: EntryId, text: string): EntryRecord {
	return { kind: "pi.user", id, conversationId: conversationIdOne, model: [{ role: "user", content: text, timestamp: 1 }] };
}

function assistant(id: EntryId, text: string): EntryRecord {
	return { kind: "pi.assistant", id, conversationId: conversationIdOne, model: [{ role: "assistant", content: [{ type: "text", text }], api: "test", provider: "test", model: "test", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, totalTokens: 0 }, stopReason: "stop", timestamp: 1 }] };
}

function toolAssistant(id: EntryId): EntryRecord {
	const name = String.fromCharCode(27) + "[31msearch" + String.fromCharCode(10) + "next" + String.fromCharCode(13) + String.fromCharCode(10) + "name" + String.fromCharCode(7);

	return { kind: "pi.assistant", id, conversationId: conversationIdOne, model: [{ role: "assistant", content: [{ type: "toolCall", id: "call-1", name, arguments: { query: "safe" } }], api: "test", provider: "test", model: "test", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, totalTokens: 0 }, stopReason: "toolUse", timestamp: 1 }] };
}

function toolResult(id: EntryId): EntryRecord {
	return { kind: "pi.tool-result", id, conversationId: conversationIdOne, model: [{ role: "toolResult", toolCallId: "call-1", toolName: "fallback", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 1 }] };
}

function emptyConversation() {
	const view = { conversation: { id: conversationIdOne, ownership: { kind: "ownerless" } }, entries: [], before: undefined, docs: {} };
	const watch = { value: view, start: () => undefined, stop: vi.fn(async () => undefined) };

	return {
		watch: vi.fn(async (_context: Context) => watch),
		entries: vi.fn(async (_query: { minEntryId?: EntryId; maxEntryId?: EntryId; order?: "ascending" | "descending" }, _size: number, _cursor?: Cursor, _context?: Context) => ({ items: [], next: undefined })),
	};
}

describe("managed-agent activity feed", () => {
	it("delivers large event bursts to synchronous observers without detaching them", async () => {
		let entries = [user(entryOne, "initial")];
		// SAFETY: Preserve the validated boundary type for this assertion.
		const view = { conversation: { id: conversationIdOne }, entries, before: undefined, docs: {} } satisfies ConversationView;
		let onWatch: ((call: { kind: "value"; value: ConversationView }) => Promise<void>) | undefined;

		const watch = {
			value: view,
			start(callback: (call: WatchCall<ConversationView>, context: Context) => Promise<void>) { onWatch = (call) => callback({ kind: "value", value: call.value, ops: [], retired: false }, BACKGROUND_CONTEXT); },
			stop: vi.fn(async () => undefined),
		};

		const conversation = {
			watch: vi.fn(async (_context: Context) => watch),
			entries: vi.fn(async (_query: { minEntryId?: EntryId; maxEntryId?: EntryId; order?: "ascending" | "descending" }, _size: number, _cursor?: Cursor, _context?: Context) => ({ items: entries, next: undefined })),
		};

		// SAFETY: Preserve the validated boundary type for this assertion.
		const service = { activityAgents: vi.fn(async () => [{ name: "worker", conversationId: conversationIdOne, active: true, workKey: "period", workStart: entryOne }]) };
		// SAFETY: Preserve the validated boundary type for this assertion.
		const feed = new ManagedAgentActivityFeed({ conversation: vi.fn(async () => conversation) }, service);
		await feed.start();
		const lines: Array<string> = [];
		feed.subscribe((event) => { if (event.type === "activity") {lines.push(event.line);} });
		entries = Array.from({ length: 400 }, (_, index) => user(entryIds[index + 2], `line-${index + 2}`));
		// SAFETY: Preserve the validated boundary type for this assertion.
		(view).entries = entries;
		await onWatch?.({ kind: "value", value: view });
		expect(lines).toHaveLength(400);
		expect(lines[0]).toContain("line-2");
		expect(lines.at(-1)).toContain("line-401");
		await feed.close();
	});

	it("sanitizes tool names before publishing single-line activity", async () => {
		const entries: Array<EntryRecord> = [toolAssistant(entryOne), toolResult(entryTwo)];

		// SAFETY: Preserve the validated boundary type for this assertion.
		const view = { conversation: { id: conversationIdOne }, entries, before: undefined, docs: {} } satisfies ConversationView;
		const watch = { value: view, start: () => undefined, stop: vi.fn(async () => undefined) };

		const conversation = {
			watch: vi.fn(async (_context: Context) => watch),
			entries: vi.fn(async (_query: { minEntryId?: EntryId; maxEntryId?: EntryId; order?: "ascending" | "descending" }, _size: number, _cursor?: Cursor, _context?: Context) => ({ items: entries, next: undefined })),
		};

		// SAFETY: Preserve the validated boundary type for this assertion.
		const service = { activityAgents: vi.fn(async () => [{ name: "worker", conversationId: conversationIdOne, active: true, workKey: "period", workStart: entryOne }]) };
		// SAFETY: Preserve the validated boundary type for this assertion.
		const feed = new ManagedAgentActivityFeed({ conversation: vi.fn(async () => conversation) }, service);
		await feed.start();
		const snapshot = feed.subscribe(() => undefined).snapshot;

		if (snapshot.type !== "snapshot") {throw new Error("Expected initial activity snapshot");}

		const lines = snapshot.agents[0]?.lines ?? [];
		expect(lines).toEqual(['[tool] [31msearch next name {"query":"safe"} — finished']);
		expect(Array.from(lines.join("\n")).some((character) => {
			const code = character.codePointAt(0) ?? 0;

			return code <= 31 || (code >= 127 && code <= 159);
		})).toBe(false);
		await feed.close();
	});

	it("emits removal before state when a managed name adopts a new conversation identity", async () => {
		const conversations = new Map([[conversationIdOne, emptyConversation()], [conversationIdTwo, emptyConversation()]]);
		const summary: ActivitySummaryFixture = { name: "worker", conversationId: conversationIdOne, active: true };
		// SAFETY: Preserve the validated boundary type for this assertion.
		const service = { activityAgents: vi.fn(async () => [summary]) };
		// SAFETY: Preserve the validated boundary type for this assertion.
		const feed = new ManagedAgentActivityFeed({ conversation: vi.fn(async (id: ConversationId) => conversations.get(id)) }, service);
		await feed.start();
		const events: Array<ActivityEvent> = [];
		feed.subscribe((event) => { events.push(event); });
		summary.conversationId = conversationIdTwo;
		await feed.refresh();
		expect(events.map((event) => event.type)).toEqual(["removed", "state"]);
		expect(events[0]).toMatchObject({ type: "removed", conversationId: conversationIdOne });
		expect(events[1]).toMatchObject({ type: "state", conversationId: conversationIdTwo, active: true });
		await feed.close();
	});

	it("emits a completed short work period discovered between polls to projection subscribers", async () => {
		let entries = [user(entryOne, "previous prompt"), assistant(entryTwo, "previous response")];
		// SAFETY: Preserve the validated boundary type for this assertion.
		const view = { conversation: { id: conversationIdOne }, entries, before: undefined, docs: {} } satisfies ConversationView;
		const watch = { value: view, start: () => undefined, stop: vi.fn(async () => undefined) };

		const conversation = {
			watch: vi.fn(async (_context: Context) => watch),
			entries: vi.fn(async (query: { minEntryId?: EntryId }, _size: number, _cursor?: Cursor, _context?: Context) => ({
				items: entries.filter((entry) => query.minEntryId === undefined || entry.id >= query.minEntryId), next: undefined,
			})),
		};

		// SAFETY: Preserve the validated boundary type for this assertion.
		const summary: ActivitySummaryFixture = { name: "worker", conversationId: conversationIdOne, active: false, workKey: "period-1", workStart: entryOne };

		const feed = new ManagedAgentActivityFeed(
			// SAFETY: Preserve the validated boundary type for this assertion.
			{ conversation: vi.fn(async () => conversation) },
			// SAFETY: Preserve the validated boundary type for this assertion.
			{ activityAgents: vi.fn(async () => [summary]) },
		);

		await feed.start();
		const delivered: Array<ActivityEvent> = [];
		let displayedLines: Array<string> = [];

		const subscription = feed.subscribe((event) => {
			delivered.push(event);

			if (event.type === "state" && event.name === "worker") {displayedLines = event.lines;}
		});

		// The short period starts and completes between feed polls, so both summaries
		// report inactive even though its projection must replace the prior period.
		entries = [user(entryOne, "previous prompt"), assistant(entryTwo, "previous response"), user(entryThree, "short task"), assistant(entryFour, "short result")];
		// SAFETY: Preserve the validated boundary type for this assertion.
		(view).entries = entries;
		summary.workKey = "period-2";
		// SAFETY: Preserve the validated boundary type for this assertion.
		summary.workStart = entryThree;
		await feed.refresh();

		const state = delivered.filter((event) => event.type === "state").at(-1);
		expect(state).toMatchObject({
			type: "state", name: "worker", active: false, workKey: "period-2", workStart: entryThree,
			projectionReady: true, lines: ["[user input]\nshort task", "[assistant]\nshort result"],
		});
		expect(displayedLines).toEqual(["[user input]\nshort task", "[assistant]\nshort result"]);
		expect(displayedLines.join("\n")).not.toContain("previous prompt");
		subscription.unsubscribe();
		await feed.close();
	});

	it("holds the previous idle projection until a new work boundary is known, then snapshots only the new period", async () => {
		let entries = [user(entryOne, "old prompt"), assistant(entryTwo, "old response")];
		// SAFETY: Preserve the validated boundary type for this assertion.
		const view = { conversation: { id: conversationIdOne }, entries, before: undefined, docs: {} } satisfies ConversationView;
		let onWatch: ((call: { kind: "value"; value: ConversationView }) => Promise<void>) | undefined;

		const watch = {
			value: view,
			start(callback: (call: WatchCall<ConversationView>, context: Context) => Promise<void>) { onWatch = (call) => callback({ kind: "value", value: call.value, ops: [], retired: false }, BACKGROUND_CONTEXT); },
			stop: vi.fn(async () => undefined),
		};

		const conversation = {
			watch: vi.fn(async (_context: Context) => watch),
			entries: vi.fn(async (query: { minEntryId?: EntryId }, _size: number, _cursor?: Cursor, _context?: Context) => ({
				items: entries.filter((entry) => query.minEntryId === undefined || entry.id >= query.minEntryId),
				next: undefined,
			})),
		};

		// SAFETY: Preserve the validated boundary type for this assertion.
		const harness = { conversation: vi.fn(async () => conversation) };
		// SAFETY: Preserve the validated boundary type for this assertion.
		const summary: ActivitySummaryFixture = { name: "worker", conversationId: conversationIdOne, active: false, workKey: "period-1", workStart: entryOne };
		// SAFETY: Preserve the validated boundary type for this assertion.
		const service = { activityAgents: vi.fn(async () => [summary]) };
		const feed = new ManagedAgentActivityFeed(harness, service);
		await feed.start();
		const events: Array<ActivityEvent> = [];
		let resolveBoundary!: (event: ActivityEvent) => void;
		const boundaryState = new Promise<ActivityEvent>((resolve) => { resolveBoundary = resolve; });

		const subscription = feed.subscribe((event) => {
			events.push(event);

			if (event.type === "state" && event.active && event.lines.some((line) => line.includes("new prompt"))) {resolveBoundary(event);}
		});

		expect(subscription.snapshot.type).toBe("snapshot");

		if (subscription.snapshot.type !== "snapshot") {throw new Error("Expected initial activity snapshot");}

		expect(subscription.snapshot.agents[0]?.lines.join("\n")).toContain("old prompt");

		// A new work period is visible before Durable has committed its first entry boundary.
		summary.active = true;
		summary.workKey = "period-2";
		delete summary.workStart;
		await feed.refresh();
		const pendingState = [...events].reverse().find((event) => event.type === "state");
		expect(pendingState).toMatchObject({ type: "state", active: true, lines: [], workKey: "period-2", projectionReady: false });

		entries = [user(entryOne, "old prompt"), assistant(entryTwo, "old response"), user(entryThree, "new prompt"), assistant(entryFour, "new response")];
		// SAFETY: Preserve the validated boundary type for this assertion.
		(view).entries = entries;
		await onWatch?.({ kind: "value", value: view });
		expect(events.some((event) => event.type === "activity")).toBe(false);
		// SAFETY: Preserve the validated boundary type for this assertion.
		summary.workStart = entryThree;
		await feed.refresh();
		const currentState = await boundaryState;
		expect(currentState).toMatchObject({ type: "state", active: true, workKey: "period-2", workStart: entryThree, projectionReady: true });

		if (currentState?.type !== "state") {throw new Error("Expected active state event");}

		expect(currentState.lines.join("\n")).toContain("new prompt");
		expect(currentState.lines.join("\n")).toContain("new response");
		expect(currentState.lines.join("\n")).not.toContain("old prompt");
		expect(currentState.lines.join("\n")).not.toContain("old response");

		const reconnected = feed.subscribe(() => undefined).snapshot;

		if (reconnected.type !== "snapshot") {throw new Error("Expected reconnect snapshot");}

		expect(reconnected.agents[0]).toMatchObject({ lines: currentState.lines, workKey: "period-2", workStart: entryThree, projectionReady: true });
		subscription.unsubscribe();
		await feed.close();
	});
});
