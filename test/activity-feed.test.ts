import { describe, expect, it, vi } from "vitest";
import { ManagedAgentActivityFeed, type ActivityEvent } from "../src/activity-feed.ts";
import type { ConversationView, EntryId } from "@earendil-works/pi-durable";

function user(id: number, text: string) {
	return { kind: "pi.user", id: id as EntryId, model: [{ role: "user", content: text }] };
}
function assistant(id: number, text: string) {
	return { kind: "pi.assistant", id: id as EntryId, model: [{ role: "assistant", content: [{ type: "text", text }] }] };
}

describe("managed-agent activity feed", () => {
	it("emits an inactive state event when a tracked name is rebound to a new conversation", async () => {
		const entriesByConversation = new Map<number, unknown[]>([
			[7, [user(1, "old task"), assistant(2, "old response")]],
			[8, [user(1, "replacement task"), assistant(2, "replacement response")]],
		]);
		const harness = { conversation: vi.fn(async (id: number) => ({
			watch: async () => ({
				value: { entries: entriesByConversation.get(id) ?? [], before: undefined } as unknown as ConversationView,
				start: vi.fn(), stop: vi.fn(async () => undefined),
			}),
			entries: async (query: { minEntryId?: EntryId }) => ({
				items: (entriesByConversation.get(id) ?? []).filter((entry: any) => query.minEntryId === undefined || entry.id >= query.minEntryId),
				next: undefined,
			}),
		})) } as any;
		const summary: any = { name: "reused", conversationId: 7, active: true, workKey: "old-work", workStart: 1 as EntryId };
		const service = { activityAgents: vi.fn(async () => [summary]) } as any;
		const feed = new ManagedAgentActivityFeed(harness, service);
		await feed.start();
		const events: ActivityEvent[] = [];
		let resolveReplacement!: (event: ActivityEvent) => void;
		const replacement = new Promise<ActivityEvent>((resolve) => { resolveReplacement = resolve; });
		const subscription = feed.subscribe((event) => {
			events.push(event);
			if (event.type === "state" && event.conversationId === 8) resolveReplacement(event);
		});
		if (subscription.snapshot.type !== "snapshot") throw new Error("Expected initial activity snapshot");
		expect(subscription.snapshot.agents[0]).toMatchObject({ conversationId: 7, active: true });

		summary.conversationId = 8;
		summary.active = false;
		summary.workKey = "new-work";
		await feed.refresh();
		const event = await replacement;
		expect(event).toMatchObject({ type: "state", name: "reused", conversationId: 8, active: false });
		if (event.type !== "state") throw new Error("Expected replacement state event");
		expect(event.lines.join("\n")).toContain("replacement task");
		expect(event.lines.join("\n")).not.toContain("old task");
		expect(events.some((item) => item.type === "removed" && item.name === "reused")).toBe(false);
		subscription.unsubscribe();
		await feed.close();
	});

	it("holds the previous idle projection until a new work boundary is known, then snapshots only the new period", async () => {
		let entries = [user(1, "old prompt"), assistant(2, "old response")];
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
		const harness = { conversation: vi.fn(async () => conversation) } as any;
		const summary: any = { name: "worker", conversationId: 7, active: false, workKey: "period-1", workStart: 1 as EntryId };
		const service = { activityAgents: vi.fn(async () => [summary]) } as any;
		const feed = new ManagedAgentActivityFeed(harness, service);
		await feed.start();
		const events: ActivityEvent[] = [];
		let resolveBoundary!: (event: ActivityEvent) => void;
		const boundaryState = new Promise<ActivityEvent>((resolve) => { resolveBoundary = resolve; });
		const subscription = feed.subscribe((event) => {
			events.push(event);
			if (event.type === "state" && event.active && event.lines.some((line) => line.includes("new prompt"))) resolveBoundary(event);
		});
		expect(subscription.snapshot.type).toBe("snapshot");
		if (subscription.snapshot.type !== "snapshot") throw new Error("Expected initial activity snapshot");
		expect(subscription.snapshot.agents[0]?.lines.join("\n")).toContain("old prompt");

		// A new work period is visible before Durable has committed its first entry boundary.
		summary.active = true;
		summary.workKey = "period-2";
		delete summary.workStart;
		await feed.refresh();
		const pendingState = [...events].reverse().find((event) => event.type === "state");
		expect(pendingState).toMatchObject({ type: "state", active: true, lines: [] });

		entries = [user(1, "old prompt"), assistant(2, "old response"), user(3, "new prompt"), assistant(4, "new response")];
		(view as any).entries = entries;
		await onWatch?.({ kind: "value", value: view });
		expect(events.some((event) => event.type === "activity")).toBe(false);
		summary.workStart = 3 as EntryId;
		await feed.refresh();
		const currentState = await boundaryState;
		expect(currentState).toMatchObject({ type: "state", active: true });
		if (currentState?.type !== "state") throw new Error("Expected active state event");
		expect(currentState.lines.join("\n")).toContain("new prompt");
		expect(currentState.lines.join("\n")).toContain("new response");
		expect(currentState.lines.join("\n")).not.toContain("old prompt");
		expect(currentState.lines.join("\n")).not.toContain("old response");

		const reconnected = feed.subscribe(() => undefined).snapshot;
		if (reconnected.type !== "snapshot") throw new Error("Expected reconnect snapshot");
		expect(reconnected.agents[0]?.lines).toEqual(currentState.lines);
		subscription.unsubscribe();
		await feed.close();
	});
});
