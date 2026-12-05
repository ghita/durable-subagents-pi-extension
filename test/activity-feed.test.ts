import { describe, expect, it, vi } from "vitest";
import { ManagedAgentActivityFeed } from '../src/activity-feed.ts';
import type { ActivityEvent } from '../src/activity-feed.ts';
import type { ConversationView, EntryId } from "@earendil-works/pi-durable";

function user(id: number, text: string) {
	// SAFETY: Preserve the validated boundary type for this assertion.
	return { kind: "pi.user", id: id as EntryId, model: [{ role: "user", content: text }] };
}

function assistant(id: number, text: string) {
	// SAFETY: Preserve the validated boundary type for this assertion.
	return { kind: "pi.assistant", id: id as EntryId, model: [{ role: "assistant", content: [{ type: "text", text }] }] };
}

describe("managed-agent activity feed", () => {
	it("delivers large event bursts to synchronous observers without detaching them", async () => {
		let entries = [user(1, "initial")];
		// SAFETY: Preserve the validated boundary type for this assertion.
		const view = { entries, before: undefined } as unknown as ConversationView;
		let onWatch: ((call: { kind: string; value: ConversationView }) => Promise<void>) | undefined;

		const watch = {
			value: view,
			start(callback: (call: { kind: string; value: ConversationView }) => Promise<void>) { onWatch = callback; },
			stop: vi.fn(async () => undefined),
		};

		const conversation = {
			watch: vi.fn(async () => watch),
			entries: vi.fn(async () => ({ items: entries, next: undefined })),
		};

		// SAFETY: Preserve the validated boundary type for this assertion.
		const service = { activityAgents: vi.fn(async () => [{ name: "worker", conversationId: 7, active: true, workKey: "period", workStart: 1 as EntryId }]) } as any;
		// SAFETY: Preserve the validated boundary type for this assertion.
		const feed = new ManagedAgentActivityFeed({ conversation: vi.fn(async () => conversation) } as any, service);
		await feed.start();
		const lines: Array<string> = [];
		feed.subscribe((event) => { if (event.type === "activity") {lines.push(event.line);} });
		entries = Array.from({ length: 401 }, (_, index) => user(index + 1, `line-${index + 1}`));
		// SAFETY: Preserve the validated boundary type for this assertion.
		(view as any).entries = entries;
		await onWatch?.({ kind: "value", value: view });
		expect(lines).toHaveLength(400);
		expect(lines[0]).toContain("line-2");
		expect(lines.at(-1)).toContain("line-401");
		await feed.close();
	});

	it("sanitizes tool names before publishing single-line activity", async () => {
		const entries = [
			{ kind: "pi.assistant", id: 1, model: [{ role: "assistant", content: [
				{ type: "toolCall", id: "call-1", name: "\u001b[31msearch\nnext\r\nname\u0007", arguments: { query: "safe" } },
			] }] },
			{ kind: "pi.tool-result", id: 2, model: [{ role: "toolResult", toolCallId: "call-1", toolName: "fallback", isError: false }] },
		];

		// SAFETY: Preserve the validated boundary type for this assertion.
		const view = { entries, before: undefined, docs: {} } as unknown as ConversationView;
		const watch = { value: view, start: () => undefined, stop: vi.fn(async () => undefined) };

		const conversation = {
			watch: vi.fn(async () => watch),
			entries: vi.fn(async () => ({ items: entries, next: undefined })),
		};

		// SAFETY: Preserve the validated boundary type for this assertion.
		const service = { activityAgents: vi.fn(async () => [{ name: "worker", conversationId: 7, active: true, workKey: "period", workStart: 1 as EntryId }]) } as any;
		// SAFETY: Preserve the validated boundary type for this assertion.
		const feed = new ManagedAgentActivityFeed({ conversation: vi.fn(async () => conversation) } as any, service);
		await feed.start();
		const snapshot = feed.subscribe(() => undefined).snapshot;

		if (snapshot.type !== "snapshot") {throw new Error("Expected initial activity snapshot");}

		const lines = snapshot.agents[0]?.lines ?? [];
		expect(lines).toEqual(['[tool] [31msearch next name {"query":"safe"} — finished']);
		expect(lines.join("\n")).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
		await feed.close();
	});

	it("emits removal before state when a managed name adopts a new conversation identity", async () => {
		const makeConversation = () => {
			// SAFETY: Preserve the validated boundary type for this assertion.
			const view = { entries: [], before: undefined, docs: {} } as unknown as ConversationView;
			const watch = { value: view, start: () => undefined, stop: vi.fn(async () => undefined) };

			return {
				watch: vi.fn(async () => watch),
				entries: vi.fn(async () => ({ items: [], next: undefined })),
			};
		};

		const conversations = new Map([[7, makeConversation()], [8, makeConversation()]]);
		const summary: any = { name: "worker", conversationId: 7, active: true };
		// SAFETY: Preserve the validated boundary type for this assertion.
		const service = { activityAgents: vi.fn(async () => [summary]) } as any;
		// SAFETY: Preserve the validated boundary type for this assertion.
		const feed = new ManagedAgentActivityFeed({ conversation: vi.fn(async (id: number) => conversations.get(id)) } as any, service);
		await feed.start();
		const events: Array<ActivityEvent> = [];
		feed.subscribe((event) => { events.push(event); });
		summary.conversationId = 8;
		await feed.refresh();
		expect(events.map((event) => event.type)).toEqual(["removed", "state"]);
		expect(events[0]).toMatchObject({ type: "removed", conversationId: 7 });
		expect(events[1]).toMatchObject({ type: "state", conversationId: 8, active: true });
		await feed.close();
	});

	it("emits a completed short work period discovered between polls to projection subscribers", async () => {
		let entries = [user(1, "previous prompt"), assistant(2, "previous response")];
		// SAFETY: Preserve the validated boundary type for this assertion.
		const view = { entries, before: undefined } as unknown as ConversationView;
		const watch = { value: view, start: () => undefined, stop: vi.fn(async () => undefined) };

		const conversation = {
			watch: vi.fn(async () => watch),
			entries: vi.fn(async (query: { minEntryId?: EntryId }) => ({
				items: entries.filter((entry) => query.minEntryId === undefined || entry.id >= query.minEntryId), next: undefined,
			})),
		};

		// SAFETY: Preserve the validated boundary type for this assertion.
		const summary: any = { name: "worker", conversationId: 7, active: false, workKey: "period-1", workStart: 1 as EntryId };

		const feed = new ManagedAgentActivityFeed(
			// SAFETY: Preserve the validated boundary type for this assertion.
			{ conversation: vi.fn(async () => conversation) } as any,
			// SAFETY: Preserve the validated boundary type for this assertion.
			{ activityAgents: vi.fn(async () => [summary]) } as any,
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
		entries = [user(1, "previous prompt"), assistant(2, "previous response"), user(3, "short task"), assistant(4, "short result")];
		// SAFETY: Preserve the validated boundary type for this assertion.
		(view as any).entries = entries;
		summary.workKey = "period-2";
		// SAFETY: Preserve the validated boundary type for this assertion.
		summary.workStart = 3 as EntryId;
		await feed.refresh();

		const state = delivered.filter((event) => event.type === "state").at(-1);
		expect(state).toMatchObject({
			type: "state", name: "worker", active: false, workKey: "period-2", workStart: 3,
			projectionReady: true, lines: ["[user input]\nshort task", "[assistant]\nshort result"],
		});
		expect(displayedLines).toEqual(["[user input]\nshort task", "[assistant]\nshort result"]);
		expect(displayedLines.join("\n")).not.toContain("previous prompt");
		subscription.unsubscribe();
		await feed.close();
	});

	it("holds the previous idle projection until a new work boundary is known, then snapshots only the new period", async () => {
		let entries = [user(1, "old prompt"), assistant(2, "old response")];
		// SAFETY: Preserve the validated boundary type for this assertion.
		const view = { entries, before: undefined } as unknown as ConversationView;
		let onWatch: ((call: { kind: string; value: ConversationView }) => Promise<void>) | undefined;

		const watch = {
			value: view,
			start(callback: (call: { kind: string; value: ConversationView }) => Promise<void>) { onWatch = callback; },
			stop: vi.fn(async () => undefined),
		};

		const conversation = {
			watch: vi.fn(async () => watch),
			entries: vi.fn(async (query: { minEntryId?: EntryId }) => ({
				items: entries.filter((entry) => query.minEntryId === undefined || entry.id >= query.minEntryId),
				next: undefined,
			})),
		};

		// SAFETY: Preserve the validated boundary type for this assertion.
		const harness = { conversation: vi.fn(async () => conversation) } as any;
		// SAFETY: Preserve the validated boundary type for this assertion.
		const summary: any = { name: "worker", conversationId: 7, active: false, workKey: "period-1", workStart: 1 as EntryId };
		// SAFETY: Preserve the validated boundary type for this assertion.
		const service = { activityAgents: vi.fn(async () => [summary]) } as any;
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

		entries = [user(1, "old prompt"), assistant(2, "old response"), user(3, "new prompt"), assistant(4, "new response")];
		// SAFETY: Preserve the validated boundary type for this assertion.
		(view as any).entries = entries;
		await onWatch?.({ kind: "value", value: view });
		expect(events.some((event) => event.type === "activity")).toBe(false);
		// SAFETY: Preserve the validated boundary type for this assertion.
		summary.workStart = 3 as EntryId;
		await feed.refresh();
		const currentState = await boundaryState;
		expect(currentState).toMatchObject({ type: "state", active: true, workKey: "period-2", workStart: 3, projectionReady: true });

		if (currentState?.type !== "state") {throw new Error("Expected active state event");}

		expect(currentState.lines.join("\n")).toContain("new prompt");
		expect(currentState.lines.join("\n")).toContain("new response");
		expect(currentState.lines.join("\n")).not.toContain("old prompt");
		expect(currentState.lines.join("\n")).not.toContain("old response");

		const reconnected = feed.subscribe(() => undefined).snapshot;

		if (reconnected.type !== "snapshot") {throw new Error("Expected reconnect snapshot");}

		expect(reconnected.agents[0]).toMatchObject({ lines: currentState.lines, workKey: "period-2", workStart: 3, projectionReady: true });
		subscription.unsubscribe();
		await feed.close();
	});
});
