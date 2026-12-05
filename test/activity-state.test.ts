import { describe, expect, it } from "vitest";
import { ActivityEventState } from '../src/activity-feed.ts';
import type { AgentActivity } from '../src/activity-feed.ts';

// SAFETY: Preserve the validated boundary type for this assertion.
const id = "conversation-1" as unknown as AgentActivity["conversationId"];

describe("shared activity event transitions", () => {
	it("replaces state from snapshots, appends activity, replaces lines on state, and removes agents", () => {
		const state = new ActivityEventState();
		state.apply({ type: "snapshot", sequence: 10, agents: [
			{ name: "worker", conversationId: id, active: true, sequence: 10, lines: ["from snapshot"] },
		] });
		expect(state.values()).toMatchObject([{ name: "worker", active: true, lines: ["from snapshot"], resetSequence: 10 }]);

		state.apply({ type: "activity", sequence: 11, name: "worker", conversationId: id, line: "live line" });
		expect(state.get("worker")?.lines).toEqual(["from snapshot", "live line"]);
		expect(state.get("worker")?.resetSequence).toBe(10);

		state.apply({ type: "state", sequence: 12, name: "worker", conversationId: id, active: false, lines: ["replacement state"] });
		expect(state.get("worker")).toMatchObject({ active: false, sequence: 12, lines: ["replacement state"], resetSequence: 12 });

		state.apply({ type: "removed", sequence: 13, name: "worker", conversationId: id });
		expect(state.get("worker")).toBeUndefined();
		expect(state.apply({ type: "state", sequence: 14, name: "worker", conversationId: id, active: true, lines: ["stale after removal"] })).toBe(false);
		expect(state.get("worker")).toBeUndefined();
		expect(state.apply({ type: "activity", sequence: 15, name: "worker", conversationId: id, line: "stale after removal" })).toBe(false);
		// SAFETY: Preserve the validated boundary type for this assertion.
		const replacement = "conversation-2" as unknown as AgentActivity["conversationId"];
		expect(state.apply({ type: "state", sequence: 16, name: "worker", conversationId: replacement, active: true, lines: ["new conversation"] })).toBe(true);
		expect(state.get("worker")?.conversationId).toBe(replacement);

		state.apply({ type: "snapshot", sequence: 17, agents: [] });
		expect(state.values()).toEqual([]);
	});

	it("advances the reset boundary on identical state replacements but not appended activity", () => {
		const state = new ActivityEventState();
		state.apply({ type: "snapshot", sequence: 1, agents: [
			{ name: "worker", conversationId: id, active: true, sequence: 1, lines: ["same line"] },
		] });
		state.apply({ type: "state", sequence: 2, name: "worker", conversationId: id, active: false, lines: ["same line"] });
		expect(state.get("worker")).toMatchObject({ resetSequence: 2, sequence: 2, lines: ["same line"] });
		state.apply({ type: "activity", sequence: 3, name: "worker", conversationId: id, line: "appended" });
		expect(state.get("worker")).toMatchObject({ resetSequence: 2, sequence: 3, lines: ["same line", "appended"] });
	});

	it("ignores stale sequences and events from a replaced conversation identity", () => {
		const state = new ActivityEventState();
		// SAFETY: Preserve the validated boundary type for this assertion.
		const replacement = "conversation-2" as unknown as AgentActivity["conversationId"];
		state.apply({ type: "snapshot", sequence: 5, agents: [
			{ name: "worker", conversationId: id, active: true, sequence: 5, lines: ["current"] },
		] });
		state.apply({ type: "removed", sequence: 6, name: "worker", conversationId: id });
		state.apply({ type: "state", sequence: 7, name: "worker", conversationId: replacement, active: true, lines: ["new conversation"] });
		const current = state.get("worker");
		expect(current).toMatchObject({ conversationId: replacement, lines: ["new conversation"] });
		expect(state.apply({ type: "state", sequence: 8, name: "worker", conversationId: id, active: false, lines: ["late old state"] })).toBe(false);
		expect(state.apply({ type: "activity", sequence: 9, name: "worker", conversationId: id, line: "late old line" })).toBe(false);
		expect(state.apply({ type: "removed", sequence: 10, name: "worker", conversationId: id })).toBe(false);
		expect(state.apply({ type: "activity", sequence: 6, name: "worker", conversationId: replacement, line: "stale sequence" })).toBe(false);
		expect(state.get("worker")?.lines).toEqual(["new conversation"]);
	});
});
