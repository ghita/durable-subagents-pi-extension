import type { ConversationId } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { ActivityState } from "../src/activity-state.ts";
import type { ActivityEvent } from "../src/activity-feed.ts";

const id = (value: string) => value as unknown as ConversationId;

describe("shared activity state transitions", () => {
	it("replays a snapshot, appends live activity, replaces state, and removes agents", () => {
		const state = new ActivityState();
		const snapshot: ActivityEvent = { type: "snapshot", sequence: 4, agents: [
			{ name: "worker", conversationId: id("c1"), active: true, sequence: 4, lines: ["starting"] },
		] };
		expect(state.apply(snapshot)).toBe(true);
		expect(state.get("worker")).toEqual({ name: "worker", conversationId: id("c1"), active: true, sequence: 4, lines: ["starting"] });
		expect(state.apply({ type: "activity", sequence: 5, name: "worker", conversationId: id("c1"), line: "working" })).toBe(true);
		expect(state.get("worker")?.lines).toEqual(["starting", "working"]);
		expect(state.apply({ type: "state", sequence: 6, name: "worker", conversationId: id("c1"), active: false, lines: ["new task"] })).toBe(true);
		expect(state.get("worker")).toMatchObject({ active: false, lines: ["new task"], sequence: 6 });
		expect(state.apply({ type: "removed", sequence: 7, name: "worker", conversationId: id("c1") })).toBe(true);
		expect(state.get("worker")).toBeUndefined();
	});

	it("rejects stale sequence numbers and events from a replaced conversation", () => {
		const state = new ActivityState();
		state.apply({ type: "snapshot", sequence: 10, agents: [
			{ name: "worker", conversationId: id("old"), active: true, sequence: 10, lines: ["old"] },
		] });
		state.apply({ type: "state", sequence: 11, name: "worker", conversationId: id("new"), active: true, lines: ["new"] });
		expect(state.apply({ type: "activity", sequence: 12, name: "worker", conversationId: id("old"), line: "stale" })).toBe(false);
		expect(state.apply({ type: "state", sequence: 13, name: "worker", conversationId: id("old"), active: false, lines: [] })).toBe(false);
		expect(state.apply({ type: "activity", sequence: 9, name: "worker", conversationId: id("new"), line: "late" })).toBe(false);
		expect(state.get("worker")).toMatchObject({ conversationId: id("new"), active: true, lines: ["new"] });
	});
});
