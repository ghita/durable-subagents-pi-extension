import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer } from 'node:net';
import type { Server } from 'node:net';
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { HerdrAgentMonitor, HerdrCliApi, HerdrPaneMissingError, HerdrPaneCreationRejectedError, herdrApiFromEnvironment, herdrHeaderText, herdrMetadataForAgent } from "../src/herdr-monitor.ts";
import type { HerdrApi, HerdrMetadata } from "../src/herdr-monitor.ts";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { ConversationId, ConversationView, EntryId, EntryRecord, JsonObject } from "@earendil-works/pi-durable";
import type { Message } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { HerdrTarget } from "../src/agent-service.ts";

interface TestAgentDocument extends JsonObject {
	model: JsonObject & { provider: string; modelId: string };
	thinkingLevel: string;
}

type TestViewDocuments = Record<string, TestAgentDocument>;

function view(docs: TestViewDocuments = {}, entries: Array<EntryRecord> = []): ConversationView {
	return { conversation: { id: ROOT_CONVERSATION_ID }, entries, docs };
}

type TestEntryMessage = Message;

type TestEntry = EntryRecord;



function userMessage(text: string): Message {
	return { role: "user", content: text, timestamp: 1 };
}

function assistantMessage(text: string): Message {
	return { role: "assistant", content: [{ type: "text", text }], api: "test", provider: "test", model: "test", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, totalTokens: 0 }, stopReason: "stop", timestamp: 1 };
}

function assistantToolMessage(): Message {
	return { role: "assistant", content: [
		{ type: "text", text: "I’ll inspect the files first." },
		{ type: "thinking", thinking: "not for the pane" },
		{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "secret.txt", content: "x".repeat(600) } },
		{ type: "toolCall", id: "bash-1", name: "bash", arguments: { command: "false" } },
	], api: "test", provider: "test", model: "test", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, totalTokens: 0 }, stopReason: "toolUse", timestamp: 1 };
}

function toolResultMessage(toolCallId: string, toolName: string, text: string, isError: boolean): Message {
	return { role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], isError, timestamp: 1 };
}

const RendererRequestSchema = Type.Object({
	id: Type.String(),
	type: Type.String(),
	text: Type.Optional(Type.String()),
});


function isEntryId(value: number): value is EntryId {
	return Value.Check(Type.Integer({ minimum: 1 }), value);
}

function fixtureEntryId(id: number): EntryId {
	if (!isEntryId(id)) {throw new Error("Invalid fixture entry ID.");}

	return id;
}

function entry(kind: string, id: number, message: TestEntryMessage): TestEntry {
	return { kind, id: fixtureEntryId(id), conversationId: ROOT_CONVERSATION_ID, model: [message] };
}

async function startFakeRenderer(socketPath: string, appended: Array<string>, legacy = false): Promise<Server> {
	const server = createServer((socket) => {
		let buffered = "";
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => {
			buffered += chunk;
			const newline = buffered.indexOf("\n");

			if (newline === -1) {return;}

			const parsed: unknown = JSON.parse(buffered.slice(0, newline));

			if (!Value.Check(RendererRequestSchema, parsed)) {throw new Error("Invalid renderer request.");}

			const request = parsed;

			if (legacy && request.type === "reset") {
				socket.end(`${JSON.stringify({ id: request.id, ok: false, error: "invalid append message" })}\n`);

				return;
			}

			if (request.type === "append" && request.text !== undefined) {appended.push(request.text);}

			socket.end(`${JSON.stringify({ id: request.id, ok: true })}\n`);
		});
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, resolve);
	});

	return server;
}

async function closeServer(server: Server | undefined): Promise<void> {
	if (server?.listening) {
		await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
	}
}

async function closeChild(child: ChildProcessWithoutNullStreams | undefined): Promise<void> {
	if (child === undefined || child.exitCode !== null) {return;}

	const exited = new Promise<void>((resolve) => { child.once("exit", () => { resolve(); }); });
	child.kill();
	await exited;
}

async function waitForChildOutput(
	child: ChildProcessWithoutNullStreams,
	getOutput: () => string,
	minimumLength: number,
): Promise<void> {
	if (getOutput().length >= minimumLength) {return;}

	await new Promise<void>((resolve, reject) => {
		const finish = (error?: Error) => {
			clearTimeout(timeout);
			child.stdout.removeListener("data", onData);
			child.removeListener("exit", onExit);

			if (error === undefined) {resolve();}
			else {reject(error);}
		};

		const onData = () => {
			if (getOutput().length >= minimumLength) {finish();}
		};

		const onExit = () => finish(new Error("Herdr pane renderer exited before all output was received."));
		const timeout = setTimeout(() => finish(new Error("Timed out waiting for Herdr pane output.")), 1000);
		child.stdout.on("data", onData);
		child.once("exit", onExit);
		onData();
	});
}

describe("Herdr CLI API adapter", () => {
	it("splits the current tab and reports pane metadata through the supported CLI API", async () => {
		const calls: Array<Array<string>> = [];
		const appended: Array<string> = [];
		let renderer: Server | undefined;

		const run = vi.fn(async (args: ReadonlyArray<string>) => {
			calls.push([...args]);

			if (args[0] === "pane" && args[1] === "run") {
				const encodedValues = [...(args[3] ?? "").matchAll(/Buffer\.from\('([^']+)','base64'\)/g)].map((match) => match[1]);
				const socketPath = encodedValues[1] === undefined ? undefined : Buffer.from(encodedValues[1], "base64").toString("utf8");

				if (socketPath !== undefined) {renderer = await startFakeRenderer(socketPath, appended);}
			}

			if (args[0] === "pane" && args[1] === "split") {
				return JSON.stringify({
					id: "cli:pane:split",
					result: { type: "pane_split", pane: { pane_id: "w1:p2", tab_id: "w1:t1" } },
				});
			}

			if (args[0] === "pane" && args[1] === "get") {
				return JSON.stringify({ id: "cli:pane:get", result: { type: "pane_info", pane: { pane_id: "w1:p2", tab_id: "w1:t1" } } });
			}

			if (args[0] === "pane" && args[1] === "layout") {
				return JSON.stringify({ id: "cli:pane:layout", result: { layout: { panes: [{ pane_id: "w1:p2", rect: { x: 10, y: 20, width: 30, height: 40 } }] } } });
			}

			return JSON.stringify({ id: "cli:ok", result: { type: "ok" } });
		});

		const api = new HerdrCliApi(run, "w1:t1");

		await expect(api.createPane("C:/project", "researcher", "w1:p1")).resolves.toEqual({ tabId: "w1:t1", paneId: "w1:p2" });
		await api.getPane("w1:p2");
		await api.reportMetadata("w1:p2", {
			displayAgent: "researcher",
			title: "researcher · test-provider/test-model · thinking high",
			tokens: { model: "test-provider/test-model", thinking: "high" },
		});
		const progress = "[assistant]\nI will inspect the project.";
		await api.appendText("w1:p2", progress);
		await api.createPane("C:/project", "writer", "w1:p3", "down");
		await expect(api.paneLayout("w1:p1")).resolves.toEqual([{ paneId: "w1:p2", rect: { x: 10, y: 20, width: 30, height: 40 } }]);
		await api.resizePane("w1:p2", "up", 0.125);

		expect(calls[0]).toEqual(["pane", "split", "w1:p1", "--direction", "right", "--no-focus", "--cwd", "C:/project"]);
		expect(calls[1]).toEqual(["pane", "rename", "w1:p2", "researcher"]);
		expect(calls[2]).toEqual(["pane", "get", "w1:p2"]);
		expect(calls[3]).toContain("--source");
		expect(calls[3]).toContain("pi-durable-subagents");
		expect(calls[3]).toContain("model=test-provider/test-model");
		const bootstrap = calls.find((args) => args[0] === "pane" && args[1] === "run")!;
		expect(bootstrap.slice(0, 3)).toEqual(["pane", "run", "w1:p2"]);
		expect(bootstrap[3]).not.toContain(progress);
		expect(bootstrap[3]).not.toContain(String.raw`\x1b[3J\x1b[2J\x1b[H`);
		expect(appended).toEqual([`${progress}\n`]);
		expect(calls[6]).toEqual(["pane", "split", "w1:p3", "--direction", "down", "--no-focus", "--cwd", "C:/project"]);
		expect(calls[8]).toEqual(["pane", "layout", "--pane", "w1:p1"]);
		expect(calls[9]).toEqual(["pane", "resize", "--direction", "up", "--amount", "0.125", "--pane", "w1:p2"]);
		await closeServer(renderer);
	});

	it("uses one persistent pane process to transport long append-only output off the command line", async () => {
		const payload = "Long assistant response. ".repeat(2000);
		const expectedRendered = `${payload}\nsecond update\n\u001b[3J\u001b[2J\u001b[Hnew occupant\n`;
		let command = "";
		let renderer: ChildProcessWithoutNullStreams | undefined;
		let rendered = "";
		const rendererScript = fileURLToPath(new URL("../src/herdr-pane-renderer.mjs", import.meta.url));

		const run = vi.fn(async (args: ReadonlyArray<string>) => {
			if (args[0] === "pane" && args[1] === "run") {
				command = args[3] ?? "";
				const encodedValues = [...command.matchAll(/Buffer\.from\('([^']+)','base64'\)/g)].map((match) => match[1]);
				const socketPath = encodedValues[1] === undefined ? undefined : Buffer.from(encodedValues[1], "base64").toString("utf8");
				const typeboxUrl = encodedValues[2] === undefined ? undefined : Buffer.from(encodedValues[2], "base64").toString("utf8");
				const typeboxValueUrl = encodedValues[3] === undefined ? undefined : Buffer.from(encodedValues[3], "base64").toString("utf8");

				if (socketPath !== undefined && typeboxUrl !== undefined && typeboxValueUrl !== undefined) {
					renderer = spawn(process.execPath, [rendererScript, socketPath, typeboxUrl, typeboxValueUrl], { stdio: ["pipe", "pipe", "pipe"] });
					renderer.stdout.setEncoding("utf8");
					renderer.stdout.on("data", (chunk: string) => { rendered += chunk; });
				}
			}

			return JSON.stringify({ result: { type: "ok" } });
		});

		const api = new HerdrCliApi(run);
		await api.appendText("w1:p3", payload);
		await api.appendText("w1:p3", "second update");
		await api.resetText("w1:p3");
		await api.appendText("w1:p3", "new occupant");
		const paneRuns = run.mock.calls.filter(([args]) => args[0] === "pane" && args[1] === "run");
		expect(paneRuns).toHaveLength(1);
		expect(command.length).toBeLessThan(1000);
		expect(command).not.toContain(payload);

		if (renderer === undefined) {throw new Error("Herdr pane renderer was not started.");}

		await waitForChildOutput(renderer, () => rendered, expectedRendered.length);
		expect(rendered).toBe(expectedRendered);
		await closeChild(renderer);
	});

	it("distinguishes failure to start the CLI from a split with an unknown outcome", async () => {
		const missing = Object.assign(new Error("not found"), { code: "ENOENT" });
		const run = vi.fn(async (_args: ReadonlyArray<string>): Promise<string> => { throw missing; });
		const api = new HerdrCliApi(run);
		await expect(api.createPane("C:/project", "agent")).rejects.toBeInstanceOf(HerdrPaneCreationRejectedError);
		const timeout = Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
		run.mockRejectedValueOnce(timeout);
		await expect(api.createPane("C:/project", "agent")).rejects.toBe(timeout);
	});

	it("uses returned pane IDs when a move changes identity and closes explicit panes", async () => {
		const run = vi.fn(async () => JSON.stringify({ result: { pane: { tab_id: "w2:t1", pane_id: "w2:p9" } } }));
		const api = new HerdrCliApi(run);
		await expect(api.movePane("w1:p2", "w2:t1", "w2:p1", "agent", "right")).resolves.toEqual({ tabId: "w2:t1", paneId: "w2:p9" });
		expect(run).toHaveBeenNthCalledWith(2, ["pane", "rename", "w2:p9", "agent"]);
		await api.closePane("w2:p9");
		expect(run).toHaveBeenLastCalledWith(["pane", "close", "w2:p9"]);
	});

	it("requires a successful workspace inventory to distinguish a missing pane from a transport failure", async () => {
		const previous = process.env.HERDR_WORKSPACE_ID;
		process.env.HERDR_WORKSPACE_ID = "w1";

		try {
			const failure = new Error("server unavailable");
			const run = vi.fn(async (_args: ReadonlyArray<string>): Promise<string> => { throw failure; });
			const api = new HerdrCliApi(run);
			await expect(api.getPane("w1:p2")).rejects.toBe(failure);
			run.mockRejectedValueOnce(failure).mockResolvedValueOnce(JSON.stringify({ result: { panes: [] } }));
			await expect(api.getPane("w1:p2")).rejects.toBeInstanceOf(HerdrPaneMissingError);
			run.mockRejectedValueOnce(failure).mockResolvedValueOnce(JSON.stringify({ result: { panes: [{ pane_id: "w1:p2" }] } }));
			await expect(api.getPane("w1:p2")).rejects.toBe(failure);
		} finally {
			if (previous === undefined) {delete process.env.HERDR_WORKSPACE_ID;} else {process.env.HERDR_WORKSPACE_ID = previous;}
		}
	});

	it("clears through append when an already-running legacy renderer does not understand reset", async () => {
		const appended: Array<string> = [];
		let renderer: Server | undefined;

		const run = vi.fn(async (args: ReadonlyArray<string>) => {
			if (args[1] === "run") {
				const encoded = [...args[3].matchAll(/Buffer\.from\('([^']+)','base64'\)/g)][1][1];
				renderer = await startFakeRenderer(Buffer.from(encoded, "base64").toString("utf8"), appended, true);
			}

			return "{}";
		});

		try {
			const api = new HerdrCliApi(run);
			await api.appendText("legacy-pane", "old occupant");
			await api.resetText("legacy-pane");
			await api.appendText("legacy-pane", "new occupant");
			expect(appended).toEqual(["old occupant\n", "\u001b[3J\u001b[2J\u001b[H", "new occupant\n"]);
			expect(run.mock.calls.filter(([args]) => args[1] === "run")).toHaveLength(1);
		} finally { await closeServer(renderer); }
	});

	it("is enabled only in a Herdr-managed pane with a workspace ID", () => {
		expect(herdrApiFromEnvironment({ HERDR_ENV: "1", HERDR_WORKSPACE_ID: "w1" })).toBeDefined();
		expect(herdrApiFromEnvironment({ HERDR_ENV: "1" })).toBeUndefined();
		expect(herdrApiFromEnvironment({ HERDR_WORKSPACE_ID: "w1" })).toBeUndefined();
	});
});

describe("feed-backed Herdr agent panes", () => {
	it("formats a stable identity header and metadata with the configured model", () => {
		const model = { provider: "test-provider", modelId: "test-model" };
		expect(herdrMetadataForAgent("researcher", model, "high")).toEqual<HerdrMetadata>({
			displayAgent: "researcher",
			title: "researcher · test-provider/test-model · thinking high",
			tokens: { model: "test-provider/test-model", thinking: "high" },
		});
		expect(herdrHeaderText("researcher", model, "high"))
			.toBe("Durable agent: researcher\nModel: test-provider/test-model\nThinking: high");
	});

	it("appends full inputs and assistant text, completed tool calls, and config changes exactly once", async () => {
		const longInput = `Please inspect this. ${"input ".repeat(100)}`;
		const longResponse = `Complete response. ${"answer ".repeat(100)}`;

		const initialEntries = [
			entry("pi.user", 1, userMessage(longInput)),
			entry("pi.assistant", 2, assistantToolMessage()),
			entry("pi.tool-result", 3, toolResultMessage("read-1", "read", "do not show read result", false)),
			entry("pi.tool-result", 4, toolResultMessage("bash-1", "bash", "do not show bash result", true)),
			entry("pi.assistant", 5, assistantMessage(longResponse)),
		];

		const initialView = view({
			"pi.agent": { model: { provider: "test-provider", modelId: "test-model" }, thinkingLevel: "high" },
		}, initialEntries);

		let currentView = initialView;

		const conversation = {
			agent: vi.fn(async () => ({ model: { provider: "test-provider", modelId: "test-model" }, thinkingLevel: "high" })),
			watch: vi.fn(async () => ({ value: initialView, start: () => undefined, stop: vi.fn(async () => undefined) })),
		};

		const target: HerdrTarget = { tabId: "w1:t3", paneId: "w1:p3" };

		const service = {
			herdrPaneCreationPending: vi.fn(async () => false),
			setHerdrPaneCreationPending: vi.fn(async () => undefined),
			herdrTarget: vi.fn(async () => undefined),
			herdrOutputVersion: vi.fn(async () => undefined),
			herdrDisplayedWorkKey: vi.fn(async () => undefined),
			setHerdrOutputVersion: vi.fn(async () => undefined),
			herdrDisplayedProjection: vi.fn(async () => undefined),
			setHerdrDisplayedProjection: vi.fn(async () => undefined),
			setHerdrDisplayedWorkKey: vi.fn(async () => undefined),
			setHerdrTarget: vi.fn(async () => undefined),
			herdrDisplayAgents: vi.fn(async () => [{ name: "researcher", conversationId: ROOT_CONVERSATION_ID, active: true, workStart: fixtureEntryId(1), workKey: "first", workOrder: 1 }]),
		};

		const appendText = vi.fn(async (_paneId: string, _text: string) => undefined);

		const api: HerdrApi = {
			createPane: vi.fn(async () => target),
			getPane: vi.fn(async () => target),
			movePane: vi.fn(async () => target),
			paneLayout: vi.fn(async () => []),
			resizePane: vi.fn(async () => undefined),
			reportMetadata: vi.fn(async () => undefined),
			appendText,
			resetText: vi.fn(async () => undefined),
			closePane: vi.fn(async () => undefined),
		};

		const initialLines = [
			`[user input]\n${longInput}`,
			"[assistant]\nI’ll inspect the files first.",
			`[tool] read ${JSON.stringify({ path: "secret.txt", content: "x".repeat(600) }).slice(0, 499)}… — finished`,
			`[tool] bash ${JSON.stringify({ command: "false" })} — failed`,
			`[assistant]\n${longResponse}`,
		];

		const monitor = new HerdrAgentMonitor({
			api,
			cwd: "C:/project",
			harness: { conversation: vi.fn(async () => conversation) },
			service,
			activityView: () => currentView,
		});

		const conversationId: ConversationId = ROOT_CONVERSATION_ID;
		const workStart = fixtureEntryId(1);
		monitor.applyActivity({ type: "snapshot", sequence: 1, agents: [{
			name: "researcher", conversationId, active: true, sequence: 1, lines: initialLines,
			workKey: "first", workStart, projectionReady: true,
		}] });
		await monitor.trackAgent("researcher", conversationId);
		expect(api.createPane).toHaveBeenCalledWith("C:/project", "researcher", undefined, "right");
		expect(service.setHerdrTarget).toHaveBeenCalledWith("researcher", target, true);
		expect(api.reportMetadata).toHaveBeenCalledOnce();
		const firstAppend = appendText.mock.calls[0]?.[1] ?? "";
		expect(firstAppend).toContain("Durable agent: researcher\nModel: test-provider/test-model\nThinking: high");
		expect(firstAppend).toContain(longInput);
		expect(firstAppend).toContain("[assistant]\nI’ll inspect the files first.");
		expect(firstAppend).toContain(longResponse);
		expect(firstAppend).not.toContain("not for the pane");
		expect(firstAppend).not.toContain("do not show read result");
		expect(firstAppend).not.toContain("do not show bash result");
		expect(firstAppend).toContain('[tool] bash {"command":"false"} — failed');
		const readLine = firstAppend.split("\n").find((line) => line.startsWith("[tool] read "))!;
		const readArguments = readLine.slice("[tool] read ".length, -" — finished".length);
		expect(readArguments).toHaveLength(500);
		expect(readArguments.endsWith("…")).toBe(true);

		const nextEntries = [...initialEntries,
			entry("pi.user", 6, userMessage("Second task.")),
			entry("pi.assistant", 7, assistantMessage("I’ll handle that too.")),
		];

		currentView = view({
			"pi.agent": { model: { provider: "openai", modelId: "gpt-next" }, thinkingLevel: "low" },
		}, nextEntries);
		// SAFETY: Preserve the validated boundary type for this assertion.
		monitor.applyActivity({ type: "activity", sequence: 2, name: "researcher", conversationId, line: "[user input]\nSecond task." });
		// SAFETY: Preserve the validated boundary type for this assertion.
		monitor.applyActivity({ type: "activity", sequence: 3, name: "researcher", conversationId, line: "[assistant]\nI’ll handle that too." });
		await monitor.refresh();
		expect(appendText).toHaveBeenCalledTimes(2);
		expect(appendText.mock.calls[1]?.[1]).toBe([
			"[config] Model changed: openai/gpt-next",
			"[config] Thinking level changed: low",
			"[user input]\nSecond task.",
			"[assistant]\nI’ll handle that too.",
		].join("\n\n"));
		expect(api.reportMetadata).toHaveBeenCalledTimes(2);
		expect(conversation.watch).not.toHaveBeenCalled();

		// SAFETY: Preserve the validated boundary type for this assertion.
		monitor.applyActivity({ type: "state", sequence: 4, name: "researcher", conversationId, active: false, lines: ["[assistant]\nfinal result"] });
		await monitor.refresh();
		expect(api.resetText).toHaveBeenCalledWith(target.paneId);
		const callsAfterState = appendText.mock.calls.length;
		// SAFETY: Preserve the validated boundary type for this assertion.
		monitor.applyActivity({ type: "activity", sequence: 3, name: "researcher", conversationId, line: "stale line" });
		await monitor.refresh();
		expect(appendText).toHaveBeenCalledTimes(callsAfterState);
		expect(appendText.mock.calls.at(-1)?.[1]).toContain("final result");
		// SAFETY: Preserve the validated boundary type for this assertion.
		monitor.applyActivity({ type: "removed", sequence: 5, name: "researcher", conversationId });
		await monitor.refresh();
		expect(api.closePane).toHaveBeenCalledWith(target.paneId);

		await monitor.close();
	});

});
