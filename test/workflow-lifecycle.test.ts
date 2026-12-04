import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentService } from "../src/agent-service.ts";
import { WorkflowLifecycle, WorkflowRunStore } from "../src/workflow-lifecycle.ts";

const directories: string[] = [];

async function temporaryDirectory(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "pi-workflow-lifecycle-"));
	directories.push(directory);
	return directory;
}

async function installWorkflow(projectDirectory: string, agentDirectory: string, source: string): Promise<void> {
	const workflowDirectory = join(projectDirectory, ".agents", "workflows");
	await mkdir(workflowDirectory, { recursive: true });
	await mkdir(agentDirectory, { recursive: true });
	await writeFile(join(workflowDirectory, "lifecycle.js"), source, "utf8");
	const workflowHash = createHash("sha256").update(source).digest("hex");
	await writeFile(join(agentDirectory, "project-workflow-approvals.json"), JSON.stringify({
		version: 1,
		projects: { [projectDirectory]: { ".agents/workflows/lifecycle.js": workflowHash } },
	}), "utf8");
}

function fakeHost(options: { waitForReport?: () => Promise<unknown> } = {}) {
	const requests: string[] = [];
	const stopped: string[] = [];
	const service = {
		presets: { entries: new Map([["review", { preset: { id: "review" } }]]) },
		requestNamedAgent: async (name: string) => {
			requests.push(name);
			return { conversationId: `conversation:${name}`, reporterTaskId: `request:${name}` };
		},
		send: async (name: string) => ({ conversationId: `conversation:${name}`, reporterTaskId: `request:${name}` }),
		waitForReport: options.waitForReport ?? (async () => ({ id: "report:1", text: "agent result" })),
		markReportDelivered: async () => undefined,
		stop: async (name: string) => { stopped.push(name); },
	};
	return {
		service: service as unknown as AgentService,
		requests,
		stopped,
		host: { service: service as unknown as AgentService, suppressReportDelivery: () => () => undefined },
	};
}

function makeLifecycle(projectDirectory: string, agentDirectory: string, sessionFile: string, service = fakeHost()) {
	const sent: Array<{ message: unknown; options: unknown }> = [];
	const notifications: Array<{ message: string; type?: string }> = [];
	const pi = { sendMessage: (message: unknown, options: unknown) => sent.push({ message, options }) } as unknown as ExtensionAPI;
	const ui = { notify: (message: string, type?: string) => notifications.push({ message, type }) } as unknown as ExtensionUIContext;
	const lifecycle = new WorkflowLifecycle({
		sessionFile,
		cwd: projectDirectory,
		agentDirectory,
		host: service.host,
		pi,
		ui,
	});
	return { lifecycle, sent, notifications, ...service };
}

function runIdFrom(response: string): string {
	const match = response.match(/run ID: ([0-9a-f-]+)/i);
	if (match === null) throw new Error(`Missing run ID in response: ${response}`);
	return match[1]!;
}

async function expectStatus(lifecycle: WorkflowLifecycle, runId: string, status: string): Promise<void> {
	await vi.waitFor(async () => expect((await lifecycle.store.get(runId))?.status).toBe(status), { timeout: 3_000 });
}

afterEach(async () => {
	await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("asynchronous workflow lifecycle", () => {
	it("returns a run ID before executing, keeps phase/log transient, and delivers one final result", async () => {
		const directory = await temporaryDirectory();
		const projectDirectory = join(directory, "project");
		const agentDirectory = join(directory, "agent-config");
		const sessionFile = join(directory, "session.jsonl");
		const marker = globalThis as typeof globalThis & { __workflowLifecycleStarted?: boolean };
		delete marker.__workflowLifecycleStarted;
		await installWorkflow(projectDirectory, agentDirectory, [
			"export default defineWorkflow({",
			" name: 'async-progress', description: 'Report transient progress.',",
			" run(_input, ctx) { globalThis.__workflowLifecycleStarted = true; ctx.phase('inspect inputs'); ctx.log('read two files'); return { ready: true }; },",
			"});",
		].join("\n"));
		const fixture = makeLifecycle(projectDirectory, agentDirectory, sessionFile);
		const response = await fixture.lifecycle.start("async-progress");
		const runId = runIdFrom(response);
		// The lifecycle schedules execution after acknowledging the accepted run.
		expect(marker.__workflowLifecycleStarted).toBeUndefined();
		await expectStatus(fixture.lifecycle, runId, "completed");
		expect(marker.__workflowLifecycleStarted).toBe(true);
		delete marker.__workflowLifecycleStarted;
		const record = await fixture.lifecycle.store.get(runId);
		expect(record).toMatchObject({ runId, workflowName: "async-progress", status: "completed", involvedAgents: [] });
		expect(record?.workflowHash).toMatch(/^[a-f0-9]{64}$/);
		expect(fixture.notifications.map(({ message }) => message)).toEqual([
			expect.stringContaining("phase: inspect inputs"),
			expect.stringContaining("log: read two files"),
		]);
		expect(fixture.sent).toHaveLength(1);
		expect(fixture.sent[0]?.message).toMatchObject({
			customType: "project-workflow-result",
			content: expect.stringContaining('{"ready":true}'),
			details: { runId, workflowName: "async-progress" },
		});
		expect(fixture.sent[0]?.options).toEqual({ triggerTurn: true, deliverAs: "steer" });
		const stored = JSON.parse(await readFile(fixture.lifecycle.store.path, "utf8")) as Array<Record<string, unknown>>;
		expect(Object.keys(stored[0]!).sort()).toEqual(["involvedAgents", "runId", "status", "workflowHash", "workflowName"]);
		expect(JSON.stringify(stored)).not.toMatch(/inspect inputs|read two files|ready/);
		expect(JSON.stringify(fixture.sent)).not.toMatch(/inspect inputs|read two files/);
		// Existing completed results are not replayed when a new lifecycle manager opens the same session.
		const reopened = makeLifecycle(projectDirectory, agentDirectory, sessionFile);
		await reopened.lifecycle.initialize();
		expect(reopened.sent).toHaveLength(0);
	});

	it("records failures without delivering a successful result", async () => {
		const directory = await temporaryDirectory();
		const projectDirectory = join(directory, "project");
		const agentDirectory = join(directory, "agent-config");
		const sessionFile = join(directory, "session.jsonl");
		await installWorkflow(projectDirectory, agentDirectory, [
			"export default defineWorkflow({",
			" name: 'failure', description: 'Fail after starting.',",
			" run() { throw new Error('workflow failed'); },",
			"});",
		].join("\n"));
		const fixture = makeLifecycle(projectDirectory, agentDirectory, sessionFile);
		const runId = runIdFrom(await fixture.lifecycle.start("failure"));
		await expectStatus(fixture.lifecycle, runId, "failed");
		expect(fixture.sent).toHaveLength(0);
		expect(fixture.notifications.at(-1)?.message).toContain("workflow failed");
	});

	it("cancels the run and stops each involved named agent", async () => {
		const directory = await temporaryDirectory();
		const projectDirectory = join(directory, "project");
		const agentDirectory = join(directory, "agent-config");
		const sessionFile = join(directory, "session.jsonl");
		await installWorkflow(projectDirectory, agentDirectory, [
			"export default defineWorkflow({",
			" name: 'cancel-me', description: 'Wait for an agent report.',",
			" run(_input, ctx) { return ctx.agent('wait for cancellation', { name: 'shared-worker', presetId: 'review' }); },",
			"});",
		].join("\n"));
		let notifyWaiting!: () => void;
		const waiting = new Promise<void>((resolve) => { notifyWaiting = resolve; });
		const service = fakeHost({ waitForReport: async () => { notifyWaiting(); return new Promise(() => undefined); } });
		const otherWorkOnNamedAgent = new Set(["shared-worker"]);
		const stopByName = service.service.stop.bind(service.service);
		service.service.stop = async (name: string) => {
			otherWorkOnNamedAgent.delete(name);
			await stopByName(name);
		};
		const fixture = makeLifecycle(projectDirectory, agentDirectory, sessionFile, service);
		const runId = runIdFrom(await fixture.lifecycle.start("cancel-me"));
		await waiting;
		expect(await fixture.lifecycle.store.get(runId)).toMatchObject({ status: "running", involvedAgents: ["shared-worker"] });
		await expect(fixture.lifecycle.cancel(runId)).resolves.toContain("Cancelled workflow run");
		await expectStatus(fixture.lifecycle, runId, "cancelled");
		await vi.waitFor(() => expect(fixture.stopped).toContain("shared-worker"));
		expect(otherWorkOnNamedAgent.size).toBe(0);
		expect(fixture.sent).toHaveLength(0);
	});

	it("marks unfinished runs interrupted on restart and stops all recorded agents without resuming", async () => {
		const directory = await temporaryDirectory();
		const sessionFile = join(directory, "session.jsonl");
		const store = new WorkflowRunStore(sessionFile);
		const record = await store.create("unfinished", "a".repeat(64));
		await store.addAgent(record.runId, "first-agent");
		await store.addAgent(record.runId, "second-agent");
		const projectDirectory = join(directory, "project");
		const agentDirectory = join(directory, "agent-config");
		const fixture = makeLifecycle(projectDirectory, agentDirectory, sessionFile);
		await fixture.lifecycle.initialize();
		expect(await fixture.lifecycle.store.get(record.runId)).toMatchObject({ status: "interrupted", involvedAgents: ["first-agent", "second-agent"] });
		expect(fixture.stopped.sort()).toEqual(["first-agent", "second-agent"]);
		expect(fixture.requests).toHaveLength(0);
		expect(fixture.sent).toHaveLength(0);
	});

	it("aborts old in-memory work on extension reload before new-manager recovery", async () => {
		const directory = await temporaryDirectory();
		const projectDirectory = join(directory, "project");
		const agentDirectory = join(directory, "agent-config");
		const sessionFile = join(directory, "session.jsonl");
		await installWorkflow(projectDirectory, agentDirectory, [
			"export default defineWorkflow({",
			" name: 'reload-me', description: 'Remain active across an extension reload.',",
			" run(_input, ctx) { return ctx.agent('wait', { name: 'reload-worker', presetId: 'review' }); },",
			"});",
		].join("\n"));
		let notifyWaiting!: () => void;
		const waiting = new Promise<void>((resolve) => { notifyWaiting = resolve; });
		const service = fakeHost({ waitForReport: async () => { notifyWaiting(); return new Promise(() => undefined); } });
		const first = makeLifecycle(projectDirectory, agentDirectory, sessionFile, service);
		const runId = runIdFrom(await first.lifecycle.start("reload-me"));
		await waiting;
		await first.lifecycle.abortForExtensionRestart();
		const reopened = makeLifecycle(projectDirectory, agentDirectory, sessionFile, service);
		await reopened.lifecycle.initialize();
		expect(await reopened.lifecycle.store.get(runId)).toMatchObject({ status: "interrupted", involvedAgents: ["reload-worker"] });
		expect(service.stopped).toContain("reload-worker");
		expect(first.sent).toHaveLength(0);
		expect(reopened.sent).toHaveLength(0);
	});

	it("stores lifecycle state in its own minimal per-session document", async () => {
		const directory = await temporaryDirectory();
		const sessionFile = join(directory, "session.jsonl");
		const store = new WorkflowRunStore(sessionFile);
		const record = await store.create("identity", "b".repeat(64));
		const manifest = JSON.parse(await readFile(store.path, "utf8")) as Array<Record<string, unknown>>;
		expect(store.path).toContain("durable-subagents-extension");
		expect(store.path).not.toContain(".durable.sqlite");
		expect(manifest).toEqual([{
			runId: record.runId,
			workflowName: "identity",
			workflowHash: "b".repeat(64),
			involvedAgents: [],
			status: "running",
		}]);
		expect(Object.keys(manifest[0]!).sort()).toEqual(["involvedAgents", "runId", "status", "workflowHash", "workflowName"]);
	});
});
