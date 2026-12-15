import { resolve } from "node:path";
import type { DurableSubagentsContext, DurableSubagentsPi } from "../src/index.ts";
import type { ManagedRuntimeContext, ManagedRuntimePi, ManagedSessionRuntime } from "../src/runtime.ts";
import type { DurableSubagentsDependencies } from "../src/index.ts";


import { beforeEach, describe, expect, it, vi } from "vitest";

interface ManagedServiceFixture {
	list(): Promise<ReadonlyArray<unknown>>;
}

interface HerdrMonitorFixture {
	paneLimit: number | undefined;
	setPaneLimit(limit: number): Promise<void>;
}

const mocks = vi.hoisted(() => ({
	open: vi.fn<(pi: ManagedRuntimePi, context: ManagedRuntimeContext, paneLimit?: number) => Promise<ManagedSessionRuntime>>(),
	databaseExists: vi.fn<(sessionFile: string | undefined) => Promise<boolean>>(),
	setLimit: vi.fn<(limit: number) => Promise<void>>(),
	close: vi.fn<() => Promise<void>>(),
	reportError: vi.fn<(error: Error) => void>(),
}));

import durableSubagents from "../src/index.ts";

function isManagedService(value: ManagedServiceFixture): value is ManagedSessionRuntime["service"] {
	return typeof value === "object" && value !== null && "list" in value;
}

function isHerdrMonitor(value: HerdrMonitorFixture): value is NonNullable<ManagedSessionRuntime["herdrMonitor"]> {
	return typeof value === "object" && value !== null && "paneLimit" in value && "setPaneLimit" in value;
}

const dependencies: DurableSubagentsDependencies = {
	openManagedSessionRuntime: mocks.open,
	durableDatabaseExists: mocks.databaseExists,
};

async function extension() {
	const commands = new Map<string, { description?: string; getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string }> | null | Promise<Array<{ value: string; label: string }> | null>; handler(args: string, context: DurableSubagentsContext): Promise<void> }>();
	const handlers = new Map<string, Parameters<DurableSubagentsPi["on"]>[1]>();
	const notify = vi.fn();
	let sessionFile = resolve("session-a.jsonl");

	const context: DurableSubagentsContext = {
		mode: "print", hasUI: true, cwd: process.cwd(),
		ui: { notify, setFooter: () => undefined, setStatus: () => undefined },
		sessionManager: {
			getSessionFile: () => sessionFile,
			getEntries: () => [],
			getCwd: () => process.cwd(),
			getLeafId: () => null,
			getSessionName: () => undefined,
		},
		model: undefined,
		thinkingLevel: "off",
		getContextUsage: () => undefined,
	};

	const pi: DurableSubagentsPi = {
		registerCommand: (name, command) => { commands.set(name, command); },
		registerTool: () => undefined,
		on: (name, handler) => { handlers.set(name, handler);

 return () => undefined; },
		sendMessage: () => undefined,
		appendUsage: () => undefined,
		getThinkingLevel: () => "off",
	};

	await durableSubagents(pi, dependencies);
	const command = commands.get("agents");
	const startHandler = handlers.get("session_start");
	const stopHandler = handlers.get("session_shutdown");

	if (command === undefined) {throw new Error("Missing agents command fixture.");}

	if (startHandler === undefined) {throw new Error("Missing session start handler fixture.");}

	if (stopHandler === undefined) {throw new Error("Missing session shutdown handler fixture.");}

	return {
		run: (args: string) => command.handler(args, context),
		complete: async (prefix: string) => await command.getArgumentCompletions?.(prefix) ?? null,
		start: (reason = "resume") => startHandler({ type: "session_start", reason }, context),
		stop: () => stopHandler({ type: "session_shutdown" }, context),
		switchSession: () => { sessionFile = resolve("session-b.jsonl"); },
		notify,
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.databaseExists.mockResolvedValue(true);
	mocks.setLimit.mockResolvedValue(undefined);
	mocks.close.mockResolvedValue(undefined);
	mocks.open.mockImplementation(async (_pi, context, paneLimit) => {
		const monitor = {
			paneLimit,
			async setPaneLimit(limit: number) { await mocks.setLimit(limit); monitor.paneLimit = limit; },
		};

		const sessionFile = context.sessionManager.getSessionFile() ?? "session.sqlite";
		const serviceCandidate = { list: async () => [] };
		const monitorCandidate = monitor;

		if (!isManagedService(serviceCandidate)) {throw new Error("Invalid managed service fixture.");}

		if (!isHerdrMonitor(monitorCandidate)) {throw new Error("Invalid Herdr monitor fixture.");}

		return {
			sessionFile,
			databasePath: `${sessionFile}.sqlite`,
			service: serviceCandidate,
			herdrMonitor: monitorCandidate,
			close: mocks.close,
			reportDisplayError: mocks.reportError,
		};
	});
});

describe("pane budget command integration", () => {
	it("reports default without opening a runtime, validates and completes", async () => {
		const ext = await extension();
		await ext.run("herdr panes");
		expect(ext.notify).toHaveBeenLastCalledWith(expect.stringContaining("budget: 3"), "info");
		expect(mocks.open).not.toHaveBeenCalled();
		await ext.run("herdr panes -1");
		expect(ext.notify).toHaveBeenLastCalledWith(expect.stringContaining("nonnegative safe integer"), "error");
		expect(mocks.open).not.toHaveBeenCalled();
		expect(await ext.complete("her")).toEqual([{ value: "herdr", label: "herdr" }]);
		expect(await ext.complete("herdr panes ")).toContainEqual({ value: "herdr panes 0", label: "0" });
		expect(await ext.complete("herdr panes 3")).toEqual([{ value: "herdr panes 3", label: "3" }]);
		expect(await ext.complete("herdr panes 3 ")).toBeNull();
		await ext.run("panes");
		expect(ext.notify).toHaveBeenLastCalledWith(expect.stringContaining("Unknown /agents action"), "error");
		await ext.run("help");
		expect(ext.notify).toHaveBeenLastCalledWith(expect.stringContaining("/agents herdr panes [K]"), "info");
	});

	it("passes zero before opening and retains the setting across session runtime recreation", async () => {
		const ext = await extension();
		await ext.run("herdr panes 0");
		expect(mocks.open.mock.calls.at(-1)?.[2]).toBe(0);
		expect(mocks.setLimit).toHaveBeenLastCalledWith(0);
		await ext.run("herdr panes 5");
		expect(mocks.setLimit).toHaveBeenLastCalledWith(5);
		await ext.stop();
		ext.switchSession();
		await ext.start();
		expect(mocks.open.mock.calls.at(-1)?.[2]).toBe(5);
		await ext.stop();
		const replacement = await extension();
		await replacement.start("resume");
		expect(mocks.open.mock.calls.at(-1)?.[2]).toBe(5);
		await replacement.stop();
		const reloaded = await extension();
		await reloaded.start("reload");
		expect(mocks.open.mock.calls.at(-1)?.[2]).toBe(3);
		await reloaded.stop();
	});

	it("reconciles an existing monitor when startup resets the runtime preference", async () => {
		const ext = await extension();
		await ext.run("herdr panes 5");
		await ext.start("startup");
		expect(mocks.setLimit).toHaveBeenLastCalledWith(3);
		expect(mocks.open).toHaveBeenCalledOnce();
		await ext.stop();
	});

	it("closes a pending open on shutdown instead of resurrecting a stale runtime", async () => {
		const ext = await extension();
		let resolveOpen!: (runtime: any) => void;
		mocks.open.mockImplementationOnce(() => new Promise((resolve) => { resolveOpen = resolve; }));
		const starting = ext.start();
		await vi.waitFor(() => expect(mocks.open).toHaveBeenCalledOnce());
		const stopping = ext.stop();
		resolveOpen({ sessionFile: resolve("session-a.jsonl"), close: mocks.close });
		await Promise.all([starting, stopping]);
		expect(mocks.close).toHaveBeenCalledOnce();
		ext.switchSession();
		await ext.start();
		expect(mocks.open).toHaveBeenCalledTimes(2);
		await ext.stop();
	});

	it("uses the latest preference when a budget command arrives during open", async () => {
		const ext = await extension();
		let resolveOpen!: (runtime: any) => void;
		mocks.open.mockImplementationOnce(() => new Promise((resolve) => { resolveOpen = resolve; }));
		const starting = ext.start();
		await vi.waitFor(() => expect(mocks.open).toHaveBeenCalledOnce());
		const resizing = ext.run("herdr panes 0");

		const monitor = { paneLimit: 3, async setPaneLimit(limit: number) {
			await mocks.setLimit(limit); monitor.paneLimit = limit;
		} };

		resolveOpen({ sessionFile: resolve("session-a.jsonl"), herdrMonitor: monitor,
			close: mocks.close, reportDisplayError: mocks.reportError });
		await Promise.all([starting, resizing]);
		expect(monitor.paneLimit).toBe(0);
		await ext.stop();
	});

	it("surfaces display reconciliation errors without claiming success", async () => {
		const ext = await extension();
		mocks.setLimit.mockRejectedValueOnce(new Error("Herdr unavailable"));
		await ext.run("herdr panes 0");
		expect(mocks.reportError).toHaveBeenCalledWith(expect.objectContaining({ message: "Herdr unavailable" }));
		expect(ext.notify).toHaveBeenLastCalledWith(expect.stringContaining("reconciliation failed"), "info");
		await ext.run("herdr panes");
		expect(ext.notify).toHaveBeenLastCalledWith(expect.stringContaining("budget: 0"), "info");
		await ext.stop();
	});
});
