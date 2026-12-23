import { createHash } from "node:crypto";
import { createServer } from 'node:net';
import type { Server } from 'node:net';
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { ConversationId } from "@earendil-works/pi-durable";

import { HcActivityObserver } from "../src/hc-activity-observer.ts";
import type { ActivityEvent, AgentActivity } from "../src/activity-feed.ts";

type TerminalRecord = { id: string; name: string; labels: Record<string, string>; alive: boolean; path: string };

const RendererMessageSchema = Type.Object({ id: Type.String(), type: Type.String(), text: Type.Optional(Type.String()) });

function parseConversationId(_name: string): ConversationId {
	return ROOT_CONVERSATION_ID;
}

const terminals = new Map<string, TerminalRecord>();
const servers = new Map<string, Server>();
const output = new Map<string, Array<string>>();
let nextId = 0;

function closeServer(path: string): Promise<void> {
	const server = servers.get(path);
	servers.delete(path);

	if (server === undefined || !server.listening) {return Promise.resolve();}

	return new Promise((resolve) => { server.close(() => resolve()); });
}

function startServer(path: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const server = createServer((socket) => {
			let buffered = "";
			socket.setEncoding("utf8");
			socket.on("data", (chunk: string) => {
				buffered += chunk;
				const newline = buffered.indexOf("\n");

				if (newline < 0) {return;}

				const parsed: unknown = JSON.parse(buffered.slice(0, newline));

				if (!Value.Check(RendererMessageSchema, parsed)) {throw new Error("Invalid renderer message.");}

				const message = parsed;

				if (message.type === "reset") {output.get(path)!.push("<reset>");}

				if (message.type === "append") {output.get(path)!.push(message.text ?? "");}

				socket.end(`${JSON.stringify({ id: message.id, ok: true })}\n`);
			});
		});

		server.once("error", reject);
		server.listen(path, () => { servers.set(path, server); resolve(); });
	});
}

const hcCalls: Array<Array<string>> = [];

async function hcRunner(args: ReadonlyArray<string>): Promise<string> {
	hcCalls.push([...args]);

	if (args[0] === "ls") {
		const labelIndex = args.indexOf("--label");
		const filter = labelIndex < 0 ? undefined : args[labelIndex + 1];
		const [key, value] = filter?.split("=") ?? [];

		return JSON.stringify([...terminals.values()].flatMap((item) => item.alive && (filter === undefined || item.labels[key] === value) ? [{ id: item.id }] : []));
	}

	if (args[0] === "get") {
		const terminal = [...terminals.values()].find((item) => item.id === args[1] || item.name === args[1]);

		if (terminal === undefined) {throw new Error("terminal not found");}

		return JSON.stringify(terminal);
	}

	if (args[0] === "run") {
		const nameIndex = args.indexOf("--name");
		const name = nameIndex >= 0 ? args[nameIndex + 1] : undefined;

		if (name === undefined) {throw new Error("HC run missing terminal name.");}

		const labels: Record<string, string> = {};

		for (let index = 0; index < args.length; index++) {
			if (args[index] === "--label") {
				const label = args[index + 1];

				if (label === undefined) {throw new Error("HC run missing label.");}

				const separator = label.indexOf("=");

				if (separator < 0) {throw new Error("Invalid HC label.");}

				labels[label.slice(0, separator)] = label.slice(separator + 1);
			}
		}

		const path = args.at(-3);

		if (path === undefined) {throw new Error("HC run missing renderer socket path.");}

		const terminal: TerminalRecord = { id: `t${++nextId}`, name, labels, alive: true, path };
		terminals.set(terminal.id, terminal);
		output.set(path, []);
		await startServer(path);

		return "";
	}

	if (args[0] === "label") {
		const terminal = [...terminals.values()].find((item) => item.id === args[1]);

		if (terminal === undefined) {throw new Error("terminal not found");}

		const label = args[2];

		if (label === undefined) {throw new Error("HC label missing.");}

		const separator = label.indexOf("=");

		if (separator < 0) {throw new Error("Invalid HC label.");}

		const key = label.slice(0, separator);
		const value = label.slice(separator + 1);

		if (value === "") {delete terminal.labels[key];} else {terminal.labels[key] = value;}

		return "";
	}

	if (args[0] === "kill") {
		const terminal = [...terminals.values()].find((item) => item.id === args[1]);

		if (terminal === undefined) {throw new Error("terminal not found");}

		terminal.alive = false;
		await closeServer(terminal.path);

		return "";
	}

	if (args[0] === "rm") {return "";}

	throw new Error(`unexpected hc command: ${args.join(" ")}`);
}

beforeEach(() => {
	hcCalls.length = 0;
	terminals.clear();
	output.clear();
	nextId = 0;
});

afterEach(async () => {
	for (const path of servers.keys()) {await closeServer(path);}

	vi.useRealTimers();
});

function agent(name: string, active: boolean, lines: Array<string> = []): AgentActivity {
	return { name, conversationId: parseConversationId(name), active, sequence: 0, lines };
}

function makeFeed(agents: Array<AgentActivity>) {
	let observer: ((event: ActivityEvent) => void | Promise<void>) | undefined;

	const snapshot: ActivityEvent = { type: "snapshot", sequence: 0, agents };

	return {
		feed: {
			subscribe(callback: typeof observer) {
				observer = callback;

				return { snapshot, unsubscribe() { observer = undefined; } };
			},
		},
		async emit(event: ActivityEvent) { await observer?.(event); },
	};
}

function recordFor(name: string): TerminalRecord | undefined { return [...terminals.values()].find((item) => item.name.includes(name)); }

const environment: NodeJS.ProcessEnv = { HC_TERMINAL_ID: "parent-terminal" };

describe("HC activity observer", () => {
	it("does nothing outside an HC-managed terminal", async () => {
		const { feed } = makeFeed([]);
		expect(await HcActivityObserver.attach(feed, {}, hcRunner)).toBeUndefined();
		expect(hcCalls).toHaveLength(0);
	});

	it("creates stable readable child names and one renderer for every active agent", async () => {
		const { feed } = makeFeed([agent("Long Agent Name / One", true, ["task one"]), agent("researcher", true, ["task two"])]);
		const observer = await HcActivityObserver.attach(feed, environment, hcRunner);
		expect(observer).toBeDefined();
		const created = [...terminals.values()];
		expect(created).toHaveLength(2);

		for (const terminal of created) {
			expect(terminal.name).toMatch(/^dsa-[a-z0-9_-]+-[a-f0-9]{10}$/);
			expect(terminal.name.length).toBeLessThanOrEqual(32);
			expect(terminal.labels["durable-subagents-observer"]).toBeTruthy();
			expect(output.get(terminal.path)).toContain("<reset>");
		}

		expect(created.map((item) => item.name).join(" ")).toContain("long-agent-name-o");
		await observer!.close();
	});

	it("adopts legacy hashed renderer names across reload and applies idle retention", async () => {
		const names = ["legacy-one", "legacy-two", "legacy-three", "legacy-four"];
		const first = makeFeed(names.map((name) => agent(name, true, [`existing work ${name}`])));
		const firstObserver = await HcActivityObserver.attach(first.feed, environment, hcRunner);
		const byAgent = new Map(names.map((name) => [name, recordFor(name)!]));

		for (const name of names) {byAgent.get(name)!.name = `dsa-${createHash("sha256").update(`parent-terminal\0${name}`).digest("hex").slice(0, 20)}`;}

		await firstObserver!.close();

		const reload = makeFeed(names.map((name) => agent(name, false)));
		const reloaded = await HcActivityObserver.attach(reload.feed, environment, hcRunner);
		const alive = [...terminals.values()].filter((item) => item.alive);
		expect(alive).toHaveLength(3);
		const evictedName = [...names].sort((left, right) => left.localeCompare(right))[0];
		expect(byAgent.get(evictedName)!.alive).toBe(false);
		const resumedName = names.find((name) => name !== evictedName)!;
		const retained = byAgent.get(resumedName)!;
		expect(retained.labels["durable-subagents-idle-since"]).toMatch(/^\d+$/);
		// SAFETY: Preserve the validated boundary type for this assertion.
		await reload.emit({ type: "state", sequence: 1, name: resumedName, conversationId: parseConversationId(resumedName), active: true, lines: ["replayed"] });
		expect([...terminals.values()].filter((item) => item.alive)).toHaveLength(3);
		expect(retained.alive).toBe(true);
		expect(retained.labels["durable-subagents-idle-since"]).toBeUndefined();
		expect(retained.id).toBe(byAgent.get(resumedName)!.id);
		await reloaded!.close();
	});

	it("uses startup snapshot time when a retained renderer has no idle marker", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-02-03T04:05:06.000Z"));
		const first = makeFeed([agent("returning-worker", true, ["work"])]);
		const firstObserver = await HcActivityObserver.attach(first.feed, environment, hcRunner);
		const terminal = recordFor("returning-worker")!;
		delete terminal.labels["durable-subagents-idle-since"];
		await firstObserver!.close();

		const reload = makeFeed([agent("returning-worker", false)]);
		const reloaded = await HcActivityObserver.attach(reload.feed, environment, hcRunner);
		expect(terminal.labels["durable-subagents-idle-since"]).toBe(String(Date.now()));
		await reloaded!.close();
	});

	it("persists idle time, retains only the three most recently idle renderers, and replays on reactivation", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		const names = ["agent-one", "agent-two", "agent-three", "agent-four"];
		const { feed, emit } = makeFeed(names.map((name) => agent(name, true, [`initial ${name}`])));
		const observer = await HcActivityObserver.attach(feed, environment, hcRunner);
		expect([...terminals.values()].filter((item) => item.alive)).toHaveLength(4);
		let sequence = 0;

		for (const name of names) {
			// SAFETY: Preserve the validated boundary type for this assertion.
			await emit({ type: "state", sequence: ++sequence, name, conversationId: parseConversationId(name), active: false, lines: [`idle ${name}`] });
			vi.setSystemTime(Date.now() + 1000);
		}

		const oldest = recordFor("agent-one");
		expect(oldest?.alive).toBe(false);
		const retained = names.slice(1).map(recordFor);
		expect(retained.every((item) => item?.alive)).toBe(true);

		for (const terminal of retained) {expect(terminal?.labels["durable-subagents-idle-since"]).toMatch(/^\d+$/);}

		const idleTimes = retained.map((terminal) => terminal?.labels["durable-subagents-idle-since"]);
		const beforeReloadCount = [...terminals.values()].filter((item) => item.alive).length;
		await observer!.close();

		const reload = makeFeed(names.map((name) => agent(name, false)));
		const reloaded = await HcActivityObserver.attach(reload.feed, environment, hcRunner);
		expect([...terminals.values()].filter((item) => item.alive)).toHaveLength(beforeReloadCount);
		expect(names.slice(1).map((name) => recordFor(name)?.labels["durable-subagents-idle-since"])).toEqual(idleTimes);
		const second = recordFor("agent-two")!;
		const previousLines = output.get(second.path)!.length;
		// SAFETY: Preserve the validated boundary type for this assertion.
		await reload.emit({ type: "state", sequence: 2, name: "agent-two", conversationId: parseConversationId("agent-two"), active: true, lines: ["replayed current work"] });
		expect(recordFor("agent-two")?.id).toBe(second.id);
		expect(second.labels["durable-subagents-idle-since"]).toBeUndefined();
		expect(output.get(second.path)!.length).toBeGreaterThan(previousLines);
		expect(output.get(second.path)).toContain("replayed current work");
		await reloaded!.close();
	});

	it("drops a renderer closed while idle without recreating it until the agent resumes", async () => {
		vi.useFakeTimers();
		const { feed, emit } = makeFeed([agent("idle-worker", true, ["work"])]);
		const observer = await HcActivityObserver.attach(feed, environment, hcRunner);
		const original = recordFor("idle-worker")!;
		// SAFETY: Preserve the validated boundary type for this assertion.
		await emit({ type: "state", sequence: 1, name: "idle-worker", conversationId: parseConversationId("idle-worker"), active: false, lines: ["finished"] });
		original.alive = false;
		await closeServer(original.path);
		await vi.advanceTimersByTimeAsync(1000);
		expect([...terminals.values()].filter((item) => item.alive)).toHaveLength(0);
		// SAFETY: Preserve the validated boundary type for this assertion.
		await emit({ type: "state", sequence: 2, name: "idle-worker", conversationId: parseConversationId("idle-worker"), active: true, lines: ["resumed work"] });
		const resumed = [...terminals.values()].filter((item) => item.alive);
		expect(resumed).toHaveLength(1);
		expect(resumed[0].id).not.toBe(original.id);
		expect(output.get(resumed[0].path)).toContain("resumed work");
		await observer!.close();
	});

	it("does not duplicate active lines in the replay projection after renderer recovery", async () => {
		vi.useFakeTimers();
		const name = "live-worker";
		const { feed, emit } = makeFeed([agent(name, false)]);
		const observer = await HcActivityObserver.attach(feed, environment, hcRunner);
		// SAFETY: Preserve the validated boundary type for this assertion.
		await emit({ type: "state", sequence: 1, name, conversationId: parseConversationId(name), active: true, lines: ["current task"] });
		// SAFETY: Preserve the validated boundary type for this assertion.
		await emit({ type: "activity", sequence: 2, name, conversationId: parseConversationId(name), line: "one live line" });
		const original = recordFor(name)!;
		await closeServer(original.path);
		await vi.advanceTimersByTimeAsync(2000);
		const recreated = [...terminals.values()].find((item) => item.alive)!;
		expect(recreated.id).not.toBe(original.id);
		await vi.waitFor(() => expect(output.get(recreated.path)).toEqual(["<reset>", "current task\n\none live line"]));
		await observer!.close();
	});

	it("does not recover a failed renderer after ownership labels no longer match", async () => {
		vi.useFakeTimers();
		const { feed } = makeFeed([agent("protected-worker", true, ["current work"])]);
		const observer = await HcActivityObserver.attach(feed, environment, hcRunner);
		const original = recordFor("protected-worker")!;
		original.labels["durable-subagents-observer"] = "someone-else";
		await closeServer(original.path);
		const runCount = hcCalls.filter((call) => call[0] === "run").length;
		await vi.advanceTimersByTimeAsync(2000);
		expect(original.alive).toBe(true);
		expect(hcCalls.filter((call) => call[0] === "run")).toHaveLength(runCount);
		expect(hcCalls.some((call) => call[0] === "kill")).toBe(false);
		await observer!.close();
	});

	it("recovers an unhealthy active renderer only after two failed health pings", async () => {
		vi.useFakeTimers();
		const { feed } = makeFeed([agent("worker", true, ["current work"])]);
		const observer = await HcActivityObserver.attach(feed, environment, hcRunner);
		const original = recordFor("worker")!;
		await closeServer(original.path);
		await vi.advanceTimersByTimeAsync(1000);
		expect([...terminals.values()].filter((item) => item.alive)).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1000);
		const active = [...terminals.values()].filter((item) => item.alive);
		expect(active).toHaveLength(1);
		expect(active[0].id).not.toBe(original.id);
		expect(active[0].name).toBe(original.name);
		await observer!.close();
	});
});
