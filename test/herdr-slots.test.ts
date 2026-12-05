import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { ROOT_CONVERSATION_ID, UserEntry, AssistantEntry, ToolResultEntry } from "@earendil-works/pi-durable";
import type { ConversationId, ConversationView, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { HerdrAgentMonitor, HerdrPaneMissingError, HerdrPaneCreationRejectedError } from '../src/herdr-monitor.ts';
import type { HerdrApi } from '../src/herdr-monitor.ts';
import type { ActivityEvent } from '../src/activity-feed.ts';
import type { HerdrTarget } from "../src/agent-service.ts";

function isConversationId(value: number): value is ConversationId {
	return Value.Check(Type.Integer({ minimum: 1 }), value);
}

function fixtureConversationId(name: string): ConversationId {
	const names = ["a", "b", "c", "d", "e", "f", "g", "h"];
	const index = names.indexOf(name);

	let id: number;

	if (index >= 0) {
		id = index + 1;
	} else {
		id = 1;

		for (const character of name) {
			id = (id * 31 + character.charCodeAt(0)) % 1_000_000;
		}

		id = id + 1;
	}

	if (!isConversationId(id)) {throw new Error(`Invalid fixture conversation ID for ${name}.`);}

	return id;
}

function isEntryId(value: number): value is EntryId {
	return Value.Check(Type.Integer({ minimum: 1 }), value);
}

function fixtureEntryId(id: number): EntryId {
	if (!isEntryId(id)) {throw new Error("Invalid fixture entry ID.");}

	return id;
}

function user(id: number, text: string): EntryRecord {
	return { kind: "pi.user", id: fixtureEntryId(id), conversationId: ROOT_CONVERSATION_ID, model: [{ role: "user", content: text, timestamp: 1 }] };
}

function assistant(id: number, text: string): EntryRecord {
	return { kind: "pi.assistant", id: fixtureEntryId(id), conversationId: ROOT_CONVERSATION_ID, model: [{ role: "assistant", content: [{ type: "text", text }], api: "test", provider: "test", model: "test", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, totalTokens: 0 }, stopReason: "stop", timestamp: 1 }] };
}

function view(entries: Array<EntryRecord> = [], before?: number): ConversationView {
	return {
		conversation: { id: ROOT_CONVERSATION_ID },
		entries,
		before: before === undefined ? undefined : fixtureEntryId(before),
		docs: { "pi.agent": { model: { provider: "test", modelId: "model" }, thinkingLevel: "high" } },
	};
}

function rows(heights: Array<number>) {
	return heights.map((height, index) => ({
		paneId: `w1:p${index + 2}`,
		rect: { x: 100, y: heights.slice(0, index).reduce((a, b) => a + b, 0), width: 100, height },
	}));
}

function projectionFingerprint(workKey: string, workStart: number, lines: Array<string>, ready = true): string {
	return createHash("sha256").update(JSON.stringify([workKey, workStart, ready, lines])).digest("hex");
}

function setup(limit = 3) {
	const records = new Map<string, { name: string; conversationId: ConversationId; active: boolean; workStart?: EntryId; workKey?: string; workOrder?: number }>();
	const targets = new Map<string, HerdrTarget>();
	const outputVersions = new Map<string, number | undefined>();
	const displayedWorkKeys = new Map<string, string | undefined>();
	const displayedProjections = new Map<string, string | undefined>();
	const panes = new Map<string, HerdrTarget>();
	const views = new Map<string, ConversationView>();
	const history = new Map<string, ConversationView["entries"]>();
	const feedSeen = new Map<string, { conversationId: ConversationId; active: boolean; workKey?: string; workStart?: EntryId; view: ConversationView; lines: Array<string> }>();
	let eventSequence = 0;
	let initialSnapshotSent = false;
	let holdActivity = false;
	const stops: Array<ReturnType<typeof vi.fn>> = [];
	const output = new Map<string, string>();
	const state = { creationPending: false };

	const service = {
		herdrPaneCreationPending: vi.fn(async () => state.creationPending),
		setHerdrPaneCreationPending: vi.fn(async (pending: boolean) => { state.creationPending = pending; }),
		herdrDisplayAgents: vi.fn(async () => [...records.values()].map((record) => ({ ...record, workOrder: record.workOrder ?? 1 }))),
		herdrTarget: vi.fn(async (name: string) => targets.get(name)),
		herdrOutputVersion: vi.fn(async (name: string) => outputVersions.has(name) ? outputVersions.get(name) : targets.has(name) ? 1 : undefined),
		herdrDisplayedWorkKey: vi.fn(async (name: string) => displayedWorkKeys.get(name)),
		herdrDisplayedProjection: vi.fn(async (name: string) => displayedProjections.get(name)),
		setHerdrOutputVersion: vi.fn(async (name: string, version: number) => {
			outputVersions.set(name, version);

			if (version === 0) { displayedWorkKeys.delete(name); displayedProjections.delete(name); }
		}),
		setHerdrDisplayedWorkKey: vi.fn(async (name: string, workKey?: string) => { displayedWorkKeys.set(name, workKey); }),
		setHerdrDisplayedProjection: vi.fn(async (name: string, projection?: string) => { displayedProjections.set(name, projection); }),
		setHerdrTarget: vi.fn(async (name: string, target?: HerdrTarget, completePaneCreation = false) => {
			if (completePaneCreation) {state.creationPending = false;}

			const previous = targets.get(name);

			if (target === undefined || previous?.paneId !== target.paneId || previous?.tabId !== target.tabId) {
				outputVersions.set(name, undefined);
				displayedWorkKeys.delete(name);
				displayedProjections.delete(name);
			}

			if (target === undefined) {targets.delete(name);} else {targets.set(name, target);}
		}),
	};

	let paneId = 1;

	const api: HerdrApi = {
		createPane: vi.fn(async () => {
			const target = { tabId: "w1:t1", paneId: `w1:p${++paneId}` };
			panes.set(target.paneId, target);

			return target;
		}),
		getPane: vi.fn(async (id) => {
			const pane = panes.get(id);

			if (pane === undefined) {throw new HerdrPaneMissingError("missing");}

			return pane;
		}),
		movePane: vi.fn(async (id, tab) => {
			const target = { paneId: id, tabId: tab }; panes.set(id, target);

 return target;
		}),
		closePane: vi.fn(async (id) => { panes.delete(id); output.delete(id); }),
		paneLayout: vi.fn(async () => []),
		resizePane: vi.fn(async () => undefined),
		reportMetadata: vi.fn(async () => undefined),
		appendText: vi.fn(async (id, text) => { output.set(id, (output.get(id) ?? "") + text + "\n"); }),
		resetText: vi.fn(async (id) => { output.set(id, ""); }),
	};

	const makeMonitor = () => {
		feedSeen.clear(); eventSequence = 0; initialSnapshotSent = false;

		const monitorService = service;

		const instance = new HerdrAgentMonitor({
		api, currentPane: { tabId: "w1:t1", paneId: "w1:p1" }, paneLimit: limit,
		cwd: "C:/project", service: monitorService, onError: vi.fn(),
		activityView: (name) => views.get(name),
		harness: { conversation: async (id: ConversationId) => ({
			agent: async () => ({ model: { provider: "test", modelId: "model" }, thinkingLevel: "high" }),
			entries: async (query: { minEntryId: number; maxEntryId: number }, size: number, cursor?: string) => {
				const record = [...records.values()].find((item) => item.conversationId === id);
				const name = record?.name;
				const all = (name === undefined ? [] : history.get(name) ?? []).filter((entry) => entry.id >= query.minEntryId && entry.id <= query.maxEntryId);
				const offset = Number(cursor ?? 0);

				return { items: all.slice(offset, offset + size), next: offset + size < all.length ? String(offset + size) : undefined };
			},
		}) },
		});

		const rawRefresh = instance.refresh.bind(instance);
		instance.refresh = async () => { if (!holdActivity) {await syncActivity(instance);}

 return rawRefresh(); };

		return instance;
	};

	async function syncActivity(targetMonitor: HerdrAgentMonitor): Promise<void> {
		const summaries = [...records.values()];

		const lineSet = (name: string, start?: number) => {
			const record = records.get(name);

			if (start === undefined && record?.workKey !== undefined) {return [];}

			const allEntries = history.get(name) ?? views.get(name)?.entries ?? [];
			const calls = new Map<string, { name: string; arguments: unknown }>();

			for (const entry of allEntries) {
				if (!AssistantEntry.is(entry)) {continue;}

				const message = entry.model?.[0];

				if (message?.role === "assistant") {
					for (const part of message.content) {if (part.type === "toolCall") {calls.set(part.id, part);}}
				}
			}

			const entries = allEntries.filter((entry) => start === undefined || entry.id >= start);

			return entries.flatMap((entry) => {
				if (UserEntry.is(entry)) {
					const message = entry.model?.[0];
					const content = message?.role === "user" ? message.content : undefined;
					const text = Array.isArray(content) ? content.flatMap((part) => part.type === "text" ? [part.text] : []).join("") : content ?? "";

					return text.trim() ? [`[user input]\n${text}`] : [];
				}

				if (AssistantEntry.is(entry)) {
					const message = entry.model?.[0];
					const text = message?.role === "assistant" ? message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("") : "";

					return text.trim() ? [`[assistant]\n${text}`] : [];
				}

				if (ToolResultEntry.is(entry)) {
					const result = entry.model?.[0];

					if (result?.role !== "toolResult") {return [];}

					const call = calls.get(result.toolCallId);

					return [`[tool] ${call?.name ?? result.toolName} ${JSON.stringify(call?.arguments ?? {})} — ${result.isError ? "failed" : "finished"}`];
				}

				return [];
			});
		};

		if (!initialSnapshotSent) {
			initialSnapshotSent = true;

			const event: ActivityEvent = { type: "snapshot", sequence: ++eventSequence, agents: summaries.map((record) => ({
				name: record.name, conversationId: record.conversationId, active: record.active,
				sequence: eventSequence, lines: lineSet(record.name, record.workStart), workKey: record.workKey,
				workStart: record.workStart, projectionReady: record.workKey === undefined || record.workStart !== undefined,
			})) };

			for (const record of summaries) {feedSeen.set(record.name, { ...record, view: views.get(record.name)!, lines: lineSet(record.name, record.workStart) });}

			await Promise.resolve(targetMonitor.applyActivity(event));

			return;
		}

		for (const record of summaries) {
			const viewNow = views.get(record.name)!;
			const previous = feedSeen.get(record.name);

			if (previous?.conversationId === record.conversationId && previous.active === record.active && previous.workKey === record.workKey && previous.workStart === record.workStart && previous.view === viewNow) {continue;}

			const lines = lineSet(record.name, record.workStart);
			const sameWork = previous?.conversationId === record.conversationId && previous.active === record.active && previous.workKey === record.workKey && previous.workStart === record.workStart;

			if (sameWork && previous !== undefined && lines.length >= previous.lines.length && previous.lines.every((line, index) => line === lines[index])) {
				for (const line of lines.slice(previous.lines.length)) {
					eventSequence++;
					await Promise.resolve(targetMonitor.applyActivity({ type: "activity", sequence: eventSequence, name: record.name, conversationId: record.conversationId, line }));
				}
			} else {
				eventSequence++;
				await Promise.resolve(targetMonitor.applyActivity({ type: "state", sequence: eventSequence, name: record.name, conversationId: record.conversationId,
					active: record.active, lines, workKey: record.workKey, workStart: record.workStart,
					projectionReady: record.workKey === undefined || record.workStart !== undefined }));
			}

			feedSeen.set(record.name, { ...record, view: viewNow, lines });
		}
	}

	const monitor = makeMonitor();

	function add(name: string, active = true, entries: Array<EntryRecord> = [user(1, `${name} request`), assistant(2, `${name} result`)]) {
		records.set(name, { name, conversationId: fixtureConversationId(name), active, workStart: fixtureEntryId(1), workKey: `${name}-1`, workOrder: records.size + 1 });
		views.set(name, view(entries)); history.set(name, entries);
	}

	async function update(name: string, entries: Array<EntryRecord>, before?: number) {
		views.set(name, view(entries, before));

		if (before === undefined) {
			history.set(name, entries);
		}

		await monitor.refresh();
	}

	function shown() { return [...targets.keys()].sort(); }

	return { monitor, makeMonitor, state, api, service, records, targets, outputVersions, displayedWorkKeys, displayedProjections, panes, views, history, output, stops, add, update, shown,
		holdFeed: () => { holdActivity = true; }, releaseFeed: () => { holdActivity = false; } };
}

describe("bounded Herdr display slots", () => {
	it("bounds concurrent allocation without excluding overflow agents from observation", async () => {
		const f = setup();

		for (let i = 0; i < 20; i++) {f.add(`agent-${i}`);}

		await Promise.all([...f.records.values()].map((agent) => f.monitor.trackAgent(agent.name, agent.conversationId)));
		expect(f.panes.size).toBe(3);
		expect(f.api.createPane).toHaveBeenCalledTimes(3);
		expect(f.stops).toHaveLength(0);
		expect(f.shown()).toEqual(["agent-0", "agent-1", "agent-2"]);
		expect(f.api.createPane).toHaveBeenNthCalledWith(1, "C:/project", "agent-0", "w1:p1", "right");
		expect(f.api.createPane).toHaveBeenNthCalledWith(2, "C:/project", "agent-1", "w1:p2", "down");
		await f.monitor.close();
		expect(f.stops).toHaveLength(0);
	});

	it("retains active slots, skips finished overflow, and replaces idle output with FIFO current-work replay", async () => {
		const f = setup(1);
		f.add("a"); f.add("b"); f.add("c", true, [user(1, "old c task"), assistant(2, "old c result"), user(3, "new c task"), assistant(4, "new c progress")]);
		// SAFETY: Preserve the validated boundary type for this assertion.
		f.records.get("c")!.workStart = fixtureEntryId(3);
		await f.monitor.refresh();
		f.records.get("b")!.active = false;
		await f.monitor.refresh();
		expect(f.shown()).toEqual(["a"]);
		f.records.get("a")!.active = false;
		await f.monitor.refresh();
		expect(f.shown()).toEqual(["c"]);
		expect(f.api.createPane).toHaveBeenCalledTimes(1);
		expect(f.api.resetText).toHaveBeenCalledWith("w1:p2");
		const text = f.output.get("w1:p2")!;
		expect(text).toContain("Durable agent: c");
		expect(text).toContain("new c task"); expect(text).toContain("new c progress");
		expect(text).not.toContain("old c"); expect(text).not.toContain("a request");
		await f.monitor.close();
	});

	it("retains idle results and returning agents join behind existing waiters", async () => {
		const f = setup(1); f.add("a");
		await f.monitor.refresh();
		f.records.get("a")!.active = false;
		await f.monitor.refresh();
		expect(f.shown()).toEqual(["a"]); expect(f.api.closePane).not.toHaveBeenCalled();
		f.add("b"); await f.monitor.refresh();
		f.add("c"); await f.monitor.refresh();
		f.records.get("a")!.active = true; f.records.get("a")!.workKey = "a-2"; f.records.get("a")!.workOrder = 400;
		await f.monitor.refresh();
		f.records.get("b")!.active = false; await f.monitor.refresh();
		expect(f.shown()).toEqual(["c"]);
		f.records.get("c")!.active = false; await f.monitor.refresh();
		expect(f.shown()).toEqual(["a"]);
		await f.monitor.close();
	});

	it("replaces the longest-idle display first", async () => {
		const f = setup(2); f.add("a"); f.add("b"); await f.monitor.refresh();
		f.records.get("b")!.active = false; await f.monitor.refresh();
		f.records.get("a")!.active = false; await f.monitor.refresh();
		f.add("c"); await f.monitor.refresh();
		expect(f.shown()).toEqual(["a", "c"]);
		await f.monitor.close();
	});

	it("shrinks idle first, then newest active assignments; zero closes panes, growing preserves waiting priority", async () => {
		const f = setup();

 for (const name of ["a", "b", "c", "d"]) {f.add(name);}

		await f.monitor.refresh(); f.records.get("a")!.active = false; await f.monitor.refresh();
		// d replaces a; then shrink drops the newest assignment (d), keeping b.
		await f.monitor.setPaneLimit(1);
		expect(f.shown()).toEqual(["b"]);
		await f.monitor.setPaneLimit(2);
		expect(f.shown()).toEqual(["b", "c"]);
		await f.monitor.setPaneLimit(0); expect(f.panes.size).toBe(0); expect(f.monitor.paneLimit).toBe(0);
		expect([...f.records.values()].filter((r) => r.active)).toHaveLength(3);
		await f.monitor.setPaneLimit(3); expect(f.shown()).toEqual(["b", "c", "d"]);
		await f.monitor.close();
	});

	it("closes idle panes before active displays when shrinking", async () => {
		const f = setup(); f.add("a"); f.add("b"); f.add("c"); await f.monitor.refresh();
		f.records.get("b")!.active = false; await f.monitor.refresh();
		await f.monitor.setPaneLimit(2);
		expect(f.shown()).toEqual(["a", "c"]);
		await f.monitor.close();
	});

	it("reconciles all legacy panes before allocation, keeps active first, and ignores unrelated panes", async () => {
		const f = setup(2);

		for (let i = 0; i < 8; i++) {
			const name = `a${i}`; f.add(name, i === 6 || i === 7);
			const pane = { tabId: "w1:t0", paneId: `old-${i}` }; f.targets.set(name, pane); f.panes.set(pane.paneId, pane);
		}

		const unrelated = { tabId: "w1:t1", paneId: "unrelated" }; f.panes.set(unrelated.paneId, unrelated);
		await f.monitor.attachPersistedAgents();
		expect(f.shown()).toEqual(["a6", "a7"]);
		expect(f.panes.size).toBe(3); expect(f.panes.has("unrelated")).toBe(true);
		expect(f.api.createPane).not.toHaveBeenCalled(); expect(f.api.closePane).toHaveBeenCalledTimes(6);
		expect([...f.targets.values()].every((p) => p.tabId === "w1:t1")).toBe(true);
		await f.monitor.close();
	});

	it("does not create transient panes when initialized with zero and imports idle legacy displays for cleanup", async () => {
		const f = setup(0); f.add("a"); f.add("idle", false);
		const pane = { tabId: "w1:t1", paneId: "old" }; f.targets.set("idle", pane); f.panes.set("old", pane);
		await f.monitor.refresh(); expect(f.panes.size).toBe(0); expect(f.api.createPane).not.toHaveBeenCalled();
		await f.monitor.setPaneLimit(1); expect(f.shown()).toEqual(["a"]);
		await f.monitor.close();
	});

	it("recreates a positively missing pane, but not on generic get/close failures", async () => {
		const f = setup(1); f.add("a"); f.add("b"); await f.monitor.refresh();
		vi.mocked(f.api.getPane).mockRejectedValueOnce(new Error("CLI timed out"));
		await f.monitor.refresh(); expect(f.api.createPane).toHaveBeenCalledTimes(1);
		f.panes.delete("w1:p2"); await f.monitor.refresh();
		expect(f.api.createPane).toHaveBeenCalledTimes(2);
		vi.mocked(f.api.closePane).mockRejectedValue(new Error("close failed"));
		await f.monitor.setPaneLimit(0); expect(f.panes.size).toBe(1);
		await f.monitor.setPaneLimit(1); expect(f.api.createPane).toHaveBeenCalledTimes(2);
		await f.monitor.close();
	});

	it("suspends further splits after an uncertain create outcome instead of leaking replacements", async () => {
		const f = setup(); f.add("a"); f.add("b");
		vi.mocked(f.api.createPane).mockRejectedValue(new Error("split timed out"));
		await f.monitor.refresh(); await f.monitor.refresh(); await f.monitor.setPaneLimit(5);
		expect(f.api.createPane).toHaveBeenCalledTimes(1);
		await f.monitor.close();
	});

	it("does not emit new identity/output until reset succeeds and never writes stale occupant output", async () => {
		const f = setup(1); f.add("a"); f.add("b"); await f.monitor.refresh();
		f.records.get("a")!.active = false;
		vi.mocked(f.api.resetText).mockRejectedValueOnce(new Error("reset failed"));
		await f.monitor.refresh();
		expect(f.output.get("w1:p2")).not.toContain("Durable agent: b");
		await f.update("a", [user(1, "a request"), assistant(3, "late a output")]);
		const text = f.output.get("w1:p2")!;
		expect(text).toContain("Durable agent: b"); expect(text).not.toContain("late a output");
		await f.monitor.close();
	});

	it("replays beyond the watch window and includes all steered inputs in current work", async () => {
		const f = setup(1); f.add("a"); f.add("b"); await f.monitor.refresh();
		const entries = [user(1, "old completed task"), assistant(2, "old answer"), user(3, "current input")];

		for (let id = 4; id < 650; id++) {entries.push(assistant(id, `line ${id}`));}

		entries.push(user(650, "steer this task"), assistant(651, "latest progress"));
		// SAFETY: Preserve the validated boundary type for this assertion.
		f.records.get("b")!.workStart = fixtureEntryId(3);
		// SAFETY: Preserve the validated boundary type for this assertion.
		f.history.set("b", entries);
		await f.update("b", entries.slice(-50), 601);
		f.records.get("a")!.active = false; await f.monitor.refresh();
		const text = f.output.get("w1:p2")!;
		expect(text).toContain("current input"); expect(text).toContain("line 4"); expect(text).toContain("steer this task");
		expect(text).not.toContain("old completed task"); expect(text).not.toContain("old answer");
		await f.monitor.close();
	});

	it("does not replay old history while a queued input has no committed entry boundary yet", async () => {
		const f = setup(1); f.add("a", true, [user(1, "previous task"), assistant(2, "previous answer")]);
		f.records.get("a")!.workStart = undefined;
		await f.monitor.refresh(); expect(f.output.get("w1:p2")).not.toContain("previous task");
		// SAFETY: Preserve the validated boundary type for this assertion.
		f.records.get("a")!.workStart = fixtureEntryId(3);
		await f.update("a", [user(1, "previous task"), assistant(2, "previous answer"), user(3, "new queued input")]);
		expect(f.output.get("w1:p2")).toContain("new queued input");
		expect(f.output.get("w1:p2")).not.toContain("previous task");
		await f.monitor.close();
	});

	it("yields to an older waiter even if completion and new work both happen between polls", async () => {
		const f = setup(1); f.add("a"); f.add("b");
		f.records.get("a")!.workOrder = 100; f.records.get("b")!.workOrder = 200;
		await f.monitor.refresh();
		// The service persisted the end of a's first period and accepted its next
		// instruction before the monitor got another activity snapshot.
		f.records.get("a")!.workKey = "a-2"; f.records.get("a")!.workOrder = 300;
		await f.monitor.refresh(); expect(f.shown()).toEqual(["b"]);
		f.records.get("b")!.active = false; await f.monitor.refresh();
		expect(f.shown()).toEqual(["a"]);
		await f.monitor.close();
	});

	it("does not let a retained idle display bypass work accepted before its next instruction", async () => {
		const f = setup(1); f.add("a"); f.records.get("a")!.workOrder = 100;
		await f.monitor.refresh(); f.records.get("a")!.active = false; await f.monitor.refresh();
		f.add("b"); f.records.get("b")!.workOrder = 200;
		f.records.get("a")!.active = true; f.records.get("a")!.workKey = "a-2"; f.records.get("a")!.workOrder = 300;
		await f.monitor.refresh(); expect(f.shown()).toEqual(["b"]);
		await f.monitor.close();
	});

	it("does not duplicate a returning displayed agent when another idle slot is older", async () => {
		const f = setup(2); f.add("a"); f.add("idle"); await f.monitor.refresh();
		f.records.get("idle")!.active = false; await f.monitor.refresh();
		f.records.get("a")!.workKey = "a-2";
		await f.monitor.refresh();
		expect(f.shown()).toEqual(["a", "idle"]);
		expect(f.api.createPane).toHaveBeenCalledTimes(2);
		await f.monitor.close();
	});

	it("uses durable acceptance order rather than registry order on initial attachment", async () => {
		const f = setup(1); f.add("older-registration"); f.add("newer-registration");
		f.records.get("older-registration")!.workOrder = 200;
		f.records.get("newer-registration")!.workOrder = 100;
		await f.monitor.refresh();
		expect(f.shown()).toEqual(["newer-registration"]);
		await f.monitor.close();
	});

	it("resets a restored pane when its persisted work period differs from the current snapshot", async () => {
		const f = setup(1);

		const entries = [user(1, "prior period input"), assistant(2, "prior period output"),
			user(3, "current period input"), assistant(4, "current period output")];

		f.add("a", true, entries);
		await f.monitor.refresh();
		const pane = f.targets.get("a")!;
		expect(f.displayedWorkKeys.get("a")).toBe("a-1");
		expect(f.output.get(pane.paneId)).toContain("prior period output");
		f.records.get("a")!.workKey = "a-2";
		// SAFETY: Preserve the validated boundary type for this assertion.
		f.records.get("a")!.workStart = fixtureEntryId(3);
		f.views.set("a", view(entries));
		// SAFETY: Preserve the validated boundary type for this assertion.
		f.history.set("a", entries);
		await f.monitor.close();

		const resumed = f.makeMonitor();
		await resumed.refresh();
		expect(f.api.resetText).toHaveBeenCalledWith(pane.paneId);
		expect(f.output.get(pane.paneId)).toContain("current period input");
		expect(f.output.get(pane.paneId)).toContain("current period output");
		expect(f.output.get(pane.paneId)).not.toContain("prior period input");
		expect(f.output.get(pane.paneId)).not.toContain("prior period output");
		expect(f.displayedWorkKeys.get("a")).toBe("a-2");
		await resumed.close();
	});

	it("replays a restored pane when its persisted projection identity no longer matches the shared feed", async () => {
		const f = setup(1); f.add("a"); await f.monitor.refresh();
		const pane = f.targets.get("a")!;
		f.displayedProjections.set("a", "stale-projection-identity");
		await f.monitor.close();
		const resumed = f.makeMonitor();
		await resumed.refresh();
		expect(f.api.resetText).toHaveBeenCalledWith(pane.paneId);
		expect(f.output.get(pane.paneId)).toContain("a request");
		expect(f.displayedWorkKeys.get("a")).toBe("a-1");
		expect(f.displayedProjections.get("a")).toMatch(/^[a-f0-9]{64}$/);
		await resumed.close();
		vi.mocked(f.api.resetText).mockClear();
		const restoredAgain = f.makeMonitor(); await restoredAgain.refresh();
		expect(f.api.resetText).not.toHaveBeenCalled();
		await restoredAgain.close();
	});

	it("does not persist a newly polled work period until the shared projection boundary catches up across restart", async () => {
		const f = setup(1);
		const entries = [user(1, "old task"), assistant(2, "old result"), user(3, "current task"), assistant(4, "current result")];
		f.add("a", true, entries); await f.monitor.refresh();
		const pane = f.targets.get("a")!;
		f.records.get("a")!.workKey = "a-2";
		// SAFETY: The fixture entry ID is a branded durable EntryId.
		f.records.get("a")!.workStart = fixtureEntryId(3);
		// SAFETY: Test entries retain the branded fixture shape used by the view history.
		const historyEntries = entries;
		f.views.set("a", view(entries)); f.history.set("a", historyEntries);
		f.holdFeed();
		await f.monitor.refresh();
		expect(f.outputVersions.get("a")).toBe(0);
		expect(f.displayedWorkKeys.has("a")).toBe(false);
		await f.monitor.close();

		f.releaseFeed();
		const resumed = f.makeMonitor(); await resumed.refresh();
		expect(f.api.resetText).toHaveBeenCalledWith(pane.paneId);
		expect(f.output.get(pane.paneId)).toContain("current task");
		expect(f.output.get(pane.paneId)).toContain("current result");
		expect(f.output.get(pane.paneId)).not.toContain("old task");
		expect(f.output.get(pane.paneId)).not.toContain("old result");
		expect(f.displayedWorkKeys.get("a")).toBe("a-2");
		await resumed.close();
	});

	it("keeps pending-boundary panes uncommitted, then resets and replays when the boundary arrives", async () => {
		const f = setup(1);
		const entries = [user(1, "old task"), assistant(2, "old result"), user(3, "current task"), assistant(4, "current result")];
		f.add("a", true, entries); await f.monitor.refresh();
		const pane = f.targets.get("a")!;
		f.records.get("a")!.workKey = "a-2";
		f.records.get("a")!.workStart = undefined;
		// SAFETY: Test entries retain the branded fixture shape used by the view history.
		const historyEntries = entries;
		f.views.set("a", view(entries)); f.history.set("a", historyEntries);
		await f.monitor.refresh();
		expect(f.outputVersions.get("a")).toBe(0);
		expect(f.displayedWorkKeys.has("a")).toBe(false);
		const invalidationIndex = vi.mocked(f.service.setHerdrOutputVersion).mock.calls.findIndex(([, version]) => version === 0);
		expect(vi.mocked(f.service.setHerdrOutputVersion).mock.invocationCallOrder[invalidationIndex])
			.toBeLessThan(vi.mocked(f.api.resetText).mock.invocationCallOrder[0]);
		expect(f.output.get(pane.paneId)).not.toContain("old task");
		expect(f.output.get(pane.paneId)).not.toContain("old result");

		// SAFETY: Preserve the validated boundary type for this assertion.
		f.records.get("a")!.workStart = fixtureEntryId(3);
		await f.update("a", entries);
		expect(f.output.get(pane.paneId)).toContain("current task");
		expect(f.output.get(pane.paneId)).toContain("current result");
		expect(f.displayedWorkKeys.get("a")).toBe("a-2");
		expect(f.outputVersions.get("a")).toBe(1);
		expect(vi.mocked(f.service.setHerdrDisplayedProjection).mock.invocationCallOrder.at(-1)!)
			.toBeLessThan(vi.mocked(f.service.setHerdrOutputVersion).mock.invocationCallOrder.at(-1)!);
		await f.monitor.close();
	});

	it("clears and replays an interrupted handoff whose occupant has no committed output version", async () => {
		const f = setup(1); f.add("replacement");
		const pane = { tabId: "w1:t1", paneId: "interrupted" };
		f.targets.set("replacement", pane); f.panes.set(pane.paneId, pane);
		f.output.set(pane.paneId, "previous occupant's screen and scrollback");
		vi.mocked(f.service.herdrOutputVersion).mockResolvedValue(undefined);
		await f.monitor.attachPersistedAgents();
		expect(f.api.resetText).toHaveBeenCalledWith("interrupted");
		expect(f.output.get("interrupted")).toContain("Durable agent: replacement");
		expect(f.output.get("interrupted")).toContain("replacement request");
		expect(f.output.get("interrupted")).not.toContain("previous occupant");
		expect(f.api.createPane).not.toHaveBeenCalled();
		await f.monitor.close();
	});

	it("invalidates an old same-pane alias before a handoff, so an interrupted reset remains safe on resume", async () => {
		const f = setup(1); f.add("a"); f.add("b", false); await f.monitor.refresh();
		const pane = f.targets.get("a")!;
		// Simulate a stale alias left by a failed prior source-association cleanup.
		f.targets.set("b", pane); f.outputVersions.set("b", 1);
		f.records.get("a")!.active = false; f.records.get("b")!.active = true;
		vi.mocked(f.api.resetText).mockRejectedValueOnce(new Error("interrupted before reset"));
		await f.monitor.refresh();
		expect(f.outputVersions.get("b")).toBe(0);
		expect(f.output.get(pane.paneId)).toContain("a request");
		await f.monitor.close();
		const resumed = f.makeMonitor(); await resumed.refresh();
		expect(f.output.get(pane.paneId)).toContain("Durable agent: b");
		expect(f.output.get(pane.paneId)).not.toContain("a request");
		await resumed.close();
	});

	it("deduplicates associations left by a crash during handoff without double-counting or closing a shared target", async () => {
		const f = setup(1); f.add("previous", false); f.add("replacement");
		const pane = { tabId: "w1:t1", paneId: "shared" };
		f.targets.set("previous", pane); f.targets.set("replacement", pane); f.panes.set(pane.paneId, pane);
		await f.monitor.refresh();
		expect(f.shown()).toEqual(["replacement"]);
		expect(f.api.createPane).not.toHaveBeenCalled(); expect(f.api.closePane).not.toHaveBeenCalled();
		expect(f.output.get("shared")).toContain("Durable agent: replacement");
		await f.monitor.close();
	});

	it("recovers after a definitely rejected split without leaving a permanent reservation", async () => {
		const f = setup(1); f.add("a");
		vi.mocked(f.api.createPane).mockRejectedValueOnce(new HerdrPaneCreationRejectedError("CLI missing"));
		await f.monitor.refresh(); expect(f.state.creationPending).toBe(false);
		await f.monitor.refresh(); expect(f.shown()).toEqual(["a"]);
		await f.monitor.close();
	});

	it("recovers pending tool arguments on resume without replaying already displayed text", async () => {
		const f = setup(1);
		const call: EntryRecord = { kind: "pi.assistant", id: fixtureEntryId(2), conversationId: ROOT_CONVERSATION_ID, model: [{ role: "assistant", content: [{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "file.ts" } }], api: "test", provider: "test", model: "test", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, totalTokens: 0 }, stopReason: "toolUse", timestamp: 1 }] };
		f.add("a", true, [user(1, "already displayed input"), call]);
		const pane = { tabId: "w1:t1", paneId: "resumed" }; f.targets.set("a", pane); f.panes.set(pane.paneId, pane);
		f.displayedWorkKeys.set("a", "a-1");
		f.displayedProjections.set("a", projectionFingerprint("a-1", 1, ["[user input]\nalready displayed input"]));
		await f.monitor.refresh(); expect(f.api.appendText).not.toHaveBeenCalled();
		await f.update("a", [user(1, "already displayed input"), call, { kind: "pi.tool-result", id: fixtureEntryId(3), conversationId: ROOT_CONVERSATION_ID, model: [{ role: "toolResult", toolCallId: "read-1", toolName: "read", content: [{ type: "text", text: "finished" }], isError: false, timestamp: 1 }] }]);
		expect(f.output.get("resumed")).toContain('[tool] read {"path":"file.ts"} — finished');
		expect(f.output.get("resumed")).not.toContain("already displayed input");
		await f.monitor.close();
	});

	it("persists uncertain creation across monitor restart instead of repeating a split", async () => {
		const f = setup(1); f.add("a");
		vi.mocked(f.api.createPane).mockRejectedValue(new Error("timeout after split"));
		await f.monitor.refresh(); expect(f.state.creationPending).toBe(true);
		await f.monitor.close();
		const resumed = f.makeMonitor(); await resumed.refresh(); await resumed.refresh();
		expect(f.api.createPane).toHaveBeenCalledTimes(1);
		await resumed.close();
	});

	it("does not allocate before all persisted pane associations can be inspected", async () => {
		const f = setup(3); f.add("a"); f.add("b");
		const pane = { tabId: "w1:t1", paneId: "stored-a" }; f.targets.set("a", pane); f.panes.set(pane.paneId, pane);
		vi.mocked(f.service.herdrTarget).mockRejectedValueOnce(new Error("association read failed"));
		await f.monitor.refresh();
		expect(f.api.createPane).not.toHaveBeenCalled(); expect(f.stops).toHaveLength(0);
		await f.monitor.refresh();
		expect(f.panes.size).toBe(2); expect(f.api.createPane).toHaveBeenCalledTimes(1);
		await f.monitor.close();
	});

	it("counts a created pane during persistence failure and retries its association before further allocation", async () => {
		const f = setup(1); f.add("a"); f.add("b");
		vi.mocked(f.service.setHerdrTarget).mockRejectedValueOnce(new Error("storage unavailable"));
		await f.monitor.refresh(); expect(f.panes.size).toBe(1); expect(f.state.creationPending).toBe(true);
		await f.monitor.refresh();
		expect(f.api.createPane).toHaveBeenCalledTimes(1);
		expect(f.state.creationPending).toBe(false); expect(f.shown()).toEqual(["a"]);
		await f.monitor.close();
	});

	it("does not split when a durable creation reservation cannot be written", async () => {
		const f = setup(1); f.add("a");
		vi.mocked(f.service.setHerdrPaneCreationPending).mockRejectedValueOnce(new Error("storage unavailable"));
		await f.monitor.refresh(); expect(f.api.createPane).not.toHaveBeenCalled();
		await f.monitor.refresh(); expect(f.api.createPane).toHaveBeenCalledTimes(1);
		await f.monitor.close();
	});

	it("returns a manually moved tracked pane to its tab without allocating a replacement", async () => {
		const f = setup(1); f.add("a"); await f.monitor.refresh();
		f.panes.set("w1:p2", { paneId: "w1:p2", tabId: "w1:t9" });
		await f.monitor.refresh();
		expect(f.api.movePane).toHaveBeenLastCalledWith("w1:p2", "w1:t1", "w1:p1", "a", "right");
		expect(f.api.createPane).toHaveBeenCalledTimes(1);
		await f.monitor.close();
	});

	it("reflows restored panes beside the main pane, then below the preceding display", async () => {
		const f = setup(2); f.add("a"); f.add("b");

		for (const name of ["a", "b"]) {
			const pane = { tabId: "w1:t9", paneId: `old-${name}` }; f.targets.set(name, pane); f.panes.set(pane.paneId, pane);
		}

		await f.monitor.refresh();
		expect(f.api.movePane).toHaveBeenNthCalledWith(1, "old-a", "w1:t1", "w1:p1", "a", "right");
		expect(f.api.movePane).toHaveBeenNthCalledWith(2, "old-b", "w1:t1", "old-a", "b", "down");
		await f.monitor.close();
	});

	it("equalizes display rows after topology changes but does not keep overriding manual resizing", async () => {
		const f = setup(3);

 for (const name of ["a", "b", "c"]) {f.add(name);}

		vi.mocked(f.api.paneLayout).mockResolvedValueOnce(rows([30, 15, 15])).mockResolvedValue(rows([20, 20, 20]));
		await f.monitor.refresh();
		expect(f.api.resizePane).toHaveBeenCalledExactlyOnceWith("w1:p2", "up", expect.closeTo(1 / 6, 5));
		const count = vi.mocked(f.api.paneLayout).mock.calls.length;
		await f.monitor.refresh(); expect(f.api.paneLayout).toHaveBeenCalledTimes(count);
		await f.monitor.close();
	});

	it("never treats the main Pi pane as an owned display even if an association is corrupt", async () => {
		const f = setup(0); f.add("a");
		f.targets.set("a", { tabId: "w1:t1", paneId: "w1:p1" });
		await f.monitor.refresh();
		expect(f.api.closePane).not.toHaveBeenCalled(); expect(f.api.movePane).not.toHaveBeenCalled();
		expect(f.shown()).toEqual([]);
		await f.monitor.close();
	});

	it("validates limits without mutating state and leaves panes alive on shutdown for resume", async () => {
		const f = setup(); f.add("a"); await f.monitor.refresh();

		for (const value of [-1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {expect(() => f.monitor.setPaneLimit(value)).toThrow();}

		expect(f.monitor.paneLimit).toBe(3);
		await f.monitor.close(); await f.monitor.refresh();
		expect(f.panes.size).toBe(1); expect(f.api.closePane).not.toHaveBeenCalled();
	});
});
