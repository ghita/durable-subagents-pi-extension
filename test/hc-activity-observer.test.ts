import { createHash } from "node:crypto";
import { createServer } from 'node:net';
import type { Server } from 'node:net';
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const hcMock = vi.hoisted(() => ({ execFile: vi.fn() }));

vi.mock("node:child_process", () => ({
	execFile: Object.assign(hcMock.execFile, {
		[Symbol.for("nodejs.util.promisify.custom")]: (file: string, args: Array<string>, options: unknown) => new Promise((resolve, reject) => {
			hcMock.execFile(file, args, options, (error: Error | null, stdout: string, stderr: string) => error ? reject(error) : resolve({ stdout, stderr }));
		}),
	}),
}));

import { HcActivityObserver } from "../src/hc-activity-observer.ts";
import type { ActivityEvent, AgentActivity } from "../src/activity-feed.ts";

type TerminalRecord = { id: string; name: string; labels: Record<string, string>; alive: boolean; path: string };

const terminals = new Map<string, TerminalRecord>();
const servers = new Map<string, Server>();
const output = new Map<string, Array<string>>();
let nextId = 0;

function closeServer(path: string): Promise<void> {
	const server = servers.get(path);
	servers.delete(path);

	if (server === undefined || !server.listening) {return Promise.resolve();}

	return new Promise((resolve) => server.close(() => resolve()));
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

				// SAFETY: Preserve the validated boundary type for this assertion.
				const message = JSON.parse(buffered.slice(0, newline)) as { id: string; type: string; text?: string };

				if (message.type === "reset") {output.get(path)!.push("<reset>");}

				if (message.type === "append") {output.get(path)!.push(message.text ?? "");}

				socket.end(`${JSON.stringify({ id: message.id, ok: true })}\n`);
			});
		});

		server.once("error", reject);
		server.listen(path, () => { servers.set(path, server); resolve(); });
	});
}

function callbackOf(args: Array<any>): (error: Error | null, stdout?: string, stderr?: string) => void {
	// SAFETY: Preserve the validated boundary type for this assertion.
	return args.at(-1) as (error: Error | null, stdout?: string, stderr?: string) => void;
}

beforeEach(() => {
	terminals.clear();
	output.clear();
	nextId = 0;
	hcMock.execFile.mockReset();
	hcMock.execFile.mockImplementation((file: string, args: Array<string>, ...rest: Array<any>) => {
		const callback = callbackOf(rest);
		const done = (stdout = "") => callback(null, stdout, "");
		void (async () => {
			try {
				if (args[0] === "ls") {
					const labelIndex = args.indexOf("--label");
					const filter = labelIndex < 0 ? undefined : args[labelIndex + 1];
					const [key, value] = filter?.split("=") ?? [];

					return done(JSON.stringify([...terminals.values()].flatMap((item) => item.alive && (filter === undefined || item.labels[key] === value) ? [{ id: item.id }] : [])));
				}

				if (args[0] === "get") {
					const terminal = [...terminals.values()].find((item) => item.id === args[1] || item.name === args[1]);

					if (!terminal) {throw new Error("terminal not found");}

					return done(JSON.stringify(terminal));
				}

				if (args[0] === "run") {
					const name = args[args.indexOf("--name") + 1];
					const labels: Record<string, string> = {};

					for (let index = 0; index < args.length; index++) {if (args[index] === "--label") {
						const [key, value] = args[index + 1].split("="); labels[key] = value!;
					}}

					const path = args.at(-1)!;
					const terminal: TerminalRecord = { id: `t${++nextId}`, name, labels, alive: true, path };
					terminals.set(terminal.id, terminal);
					output.set(path, []);
					await startServer(path);

					return done();
				}

				if (args[0] === "label") {
					const terminal = [...terminals.values()].find((item) => item.id === args[1]);

					if (!terminal) {throw new Error("terminal not found");}

					const [key, value] = args[2].split("=");

					if (value === "") {delete terminal.labels[key];} else {terminal.labels[key] = value!;}

					return done();
				}

				if (args[0] === "kill") {
					const terminal = [...terminals.values()].find((item) => item.id === args[1]);

					if (!terminal) {throw new Error("terminal not found");}

					terminal.alive = false;
					await closeServer(terminal.path);

					return done();
				}

				if (args[0] === "rm") {return done();}

				throw new Error(`unexpected hc command: ${args.join(" ")}`);
			} catch (error) {
				// SAFETY: Rejections from the hc mock are Error instances by the mock contract.
				callback(error as Error, "", "");
			}
		})();
	});
});

afterEach(async () => {
	for (const path of [...servers.keys()]) {await closeServer(path);}

	vi.useRealTimers();
});

function agent(name: string, active: boolean, lines: Array<string> = []): AgentActivity {
	// SAFETY: Preserve the validated boundary type for this assertion.
	return { name, conversationId: `conversation-${name}` as unknown as AgentActivity["conversationId"], active, sequence: 0, lines };
}

function makeFeed(agents: Array<AgentActivity>) {
	let observer: ((event: ActivityEvent) => void | Promise<void>) | undefined;

	return {
		// SAFETY: Preserve the validated boundary type for this assertion.
		feed: {
			subscribe(callback: typeof observer) {
				observer = callback;

				// SAFETY: Preserve the validated boundary type for this assertion.
				return { snapshot: { type: "snapshot", sequence: 0, agents } as ActivityEvent, unsubscribe() { observer = undefined; } };
			},
		} as any,
		async emit(event: ActivityEvent) { await observer?.(event); },
	};
}

function recordFor(name: string): TerminalRecord | undefined { return [...terminals.values()].find((item) => item.name.includes(name)); }

// SAFETY: Preserve the validated boundary type for this assertion.
const environment = { HC_TERMINAL_ID: "parent-terminal" } as NodeJS.ProcessEnv;

describe("HC activity observer", () => {
	it("does nothing outside an HC-managed terminal", async () => {
		const { feed } = makeFeed([]);
		expect(await HcActivityObserver.attach(feed, {})).toBeUndefined();
		expect(hcMock.execFile).not.toHaveBeenCalled();
	});

	it("creates stable readable child names and one renderer for every active agent", async () => {
		const { feed } = makeFeed([agent("Long Agent Name / One", true, ["task one"]), agent("researcher", true, ["task two"])]);
		const observer = await HcActivityObserver.attach(feed, environment);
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
		const firstObserver = await HcActivityObserver.attach(first.feed, environment);
		const byAgent = new Map(names.map((name) => [name, recordFor(name)!]));

		for (const name of names) {byAgent.get(name)!.name = `dsa-${createHash("sha256").update(`parent-terminal\0${name}`).digest("hex").slice(0, 20)}`;}

		await firstObserver!.close();

		const reload = makeFeed(names.map((name) => agent(name, false)));
		const reloaded = await HcActivityObserver.attach(reload.feed, environment);
		const alive = [...terminals.values()].filter((item) => item.alive);
		expect(alive).toHaveLength(3);
		const evictedName = [...names].sort((left, right) => left.localeCompare(right))[0];
		expect(byAgent.get(evictedName)!.alive).toBe(false);
		const resumedName = names.find((name) => name !== evictedName)!;
		const retained = byAgent.get(resumedName)!;
		expect(retained.labels["durable-subagents-idle-since"]).toMatch(/^\d+$/);
		// SAFETY: Preserve the validated boundary type for this assertion.
		await reload.emit({ type: "state", sequence: 1, name: resumedName, conversationId: `conversation-${resumedName}` as unknown as AgentActivity["conversationId"], active: true, lines: ["replayed"] });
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
		const firstObserver = await HcActivityObserver.attach(first.feed, environment);
		const terminal = recordFor("returning-worker")!;
		delete terminal.labels["durable-subagents-idle-since"];
		await firstObserver!.close();

		const reload = makeFeed([agent("returning-worker", false)]);
		const reloaded = await HcActivityObserver.attach(reload.feed, environment);
		expect(terminal.labels["durable-subagents-idle-since"]).toBe(String(Date.now()));
		await reloaded!.close();
	});

	it("persists idle time, retains only the three most recently idle renderers, and replays on reactivation", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		const names = ["agent-one", "agent-two", "agent-three", "agent-four"];
		const { feed, emit } = makeFeed(names.map((name) => agent(name, true, [`initial ${name}`])));
		const observer = await HcActivityObserver.attach(feed, environment);
		expect([...terminals.values()].filter((item) => item.alive)).toHaveLength(4);
		let sequence = 0;

		for (const name of names) {
			// SAFETY: Preserve the validated boundary type for this assertion.
			await emit({ type: "state", sequence: ++sequence, name, conversationId: `conversation-${name}` as unknown as AgentActivity["conversationId"], active: false, lines: [`idle ${name}`] });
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
		const reloaded = await HcActivityObserver.attach(reload.feed, environment);
		expect([...terminals.values()].filter((item) => item.alive)).toHaveLength(beforeReloadCount);
		expect(names.slice(1).map((name) => recordFor(name)?.labels["durable-subagents-idle-since"])).toEqual(idleTimes);
		const second = recordFor("agent-two")!;
		const previousLines = output.get(second.path)!.length;
		// SAFETY: Preserve the validated boundary type for this assertion.
		await reload.emit({ type: "state", sequence: 2, name: "agent-two", conversationId: "conversation-agent-two" as unknown as AgentActivity["conversationId"], active: true, lines: ["replayed current work"] });
		expect(recordFor("agent-two")?.id).toBe(second.id);
		expect(second.labels["durable-subagents-idle-since"]).toBeUndefined();
		expect(output.get(second.path)!.length).toBeGreaterThan(previousLines);
		expect(output.get(second.path)).toContain("replayed current work");
		await reloaded!.close();
	});

	it("drops a renderer closed while idle without recreating it until the agent resumes", async () => {
		vi.useFakeTimers();
		const { feed, emit } = makeFeed([agent("idle-worker", true, ["work"])]);
		const observer = await HcActivityObserver.attach(feed, environment);
		const original = recordFor("idle-worker")!;
		// SAFETY: Preserve the validated boundary type for this assertion.
		await emit({ type: "state", sequence: 1, name: "idle-worker", conversationId: "conversation-idle-worker" as unknown as AgentActivity["conversationId"], active: false, lines: ["finished"] });
		original.alive = false;
		await closeServer(original.path);
		await vi.advanceTimersByTimeAsync(1000);
		expect([...terminals.values()].filter((item) => item.alive)).toHaveLength(0);
		// SAFETY: Preserve the validated boundary type for this assertion.
		await emit({ type: "state", sequence: 2, name: "idle-worker", conversationId: "conversation-idle-worker" as unknown as AgentActivity["conversationId"], active: true, lines: ["resumed work"] });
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
		const observer = await HcActivityObserver.attach(feed, environment);
		// SAFETY: Preserve the validated boundary type for this assertion.
		await emit({ type: "state", sequence: 1, name, conversationId: `conversation-${name}` as unknown as AgentActivity["conversationId"], active: true, lines: ["current task"] });
		// SAFETY: Preserve the validated boundary type for this assertion.
		await emit({ type: "activity", sequence: 2, name, conversationId: `conversation-${name}` as unknown as AgentActivity["conversationId"], line: "one live line" });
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
		const observer = await HcActivityObserver.attach(feed, environment);
		const original = recordFor("protected-worker")!;
		original.labels["durable-subagents-observer"] = "someone-else";
		await closeServer(original.path);
		const runCount = hcMock.execFile.mock.calls.filter((call: Array<any>) => call[1]?.[0] === "run").length;
		await vi.advanceTimersByTimeAsync(2000);
		expect(original.alive).toBe(true);
		expect(hcMock.execFile.mock.calls.filter((call: Array<any>) => call[1]?.[0] === "run")).toHaveLength(runCount);
		expect(hcMock.execFile.mock.calls.some((call: Array<any>) => call[1]?.[0] === "kill")).toBe(false);
		await observer!.close();
	});

	it("recovers an unhealthy active renderer only after two failed health pings", async () => {
		vi.useFakeTimers();
		const { feed } = makeFeed([agent("worker", true, ["current work"])]);
		const observer = await HcActivityObserver.attach(feed, environment);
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
