import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineDoc, defineTask, Harness, MemoryStorage, UserEntry } from '@earendil-works/pi-durable';
import type { Extension, JsonObject, Storage } from '@earendil-works/pi-durable';
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ManagedAgentsDoc, openManagedAgentRuntime } from "@ghita-m/pi-durable-subagents";
import type { ManagedAgentRequest, ManagedAgentService, ManagedReportRecord, MessageResult, PrivateAgentRequest, PrivateAgentWaitOutcome, SpawnResult } from "@ghita-m/pi-durable-subagents";
import type { AgentService } from "../src/agent-service.ts";

type JsonValue = null | string | number | boolean | Array<JsonValue> | { [key: string]: JsonValue };

const directories: Array<string> = [];

function assertWaitForReportOverloads(service: ManagedAgentService, unionRequest: ManagedAgentRequest, privateRequest: PrivateAgentRequest,
	namedRequest: SpawnResult, followUp: MessageResult): void {
	const unionResult: Promise<ManagedReportRecord | undefined | PrivateAgentWaitOutcome> = service.waitForReport(unionRequest);
	const privateResult: Promise<PrivateAgentWaitOutcome> = service.waitForReport(privateRequest);
	const namedResult: Promise<ManagedReportRecord | undefined> = service.waitForReport(namedRequest);
	const followUpResult: Promise<ManagedReportRecord | undefined> = service.waitForReport(followUp);

	void [unionResult, privateResult, namedResult, followUpResult];
}

function assertAgentServiceWaitForReportOverloads(service: AgentService, unionRequest: ManagedAgentRequest, privateRequest: PrivateAgentRequest,
	namedRequest: SpawnResult, followUp: MessageResult): void {
	const unionResult: Promise<ManagedReportRecord | undefined | PrivateAgentWaitOutcome> = service.waitForReport(unionRequest);
	const privateResult: Promise<PrivateAgentWaitOutcome> = service.waitForReport(privateRequest);
	const namedResult: Promise<ManagedReportRecord | undefined> = service.waitForReport(namedRequest);
	const followUpResult: Promise<ManagedReportRecord | undefined> = service.waitForReport(followUp);

	void [unionResult, privateResult, namedResult, followUpResult];
}

void [assertWaitForReportOverloads, assertAgentServiceWaitForReportOverloads];

afterEach(async () => { await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

function hasReportId(input: JsonValue | undefined): input is { reportId: string } {
	return input !== null && typeof input === "object" && !Array.isArray(input)
		&& "reportId" in input && typeof input.reportId === "string";
}

function hasAgentName(input: JsonValue | undefined): input is { agentName: string } {
	return input !== null && typeof input === "object" && !Array.isArray(input)
		&& "agentName" in input && typeof input.agentName === "string";
}

function modelSetup(responses: Array<string> = []) {
	const faux = fauxProvider({ tokensPerSecond: 100_000, tokenSize: { min: 1, max: 1 }, models: [{ id: "runtime-model" }] });
	faux.setResponses(responses.map((response) => fauxAssistantMessage(response)));
	const models = createModels(); models.setProvider(faux.provider);
	const model = faux.getModel();

	return { faux, models, modelRef: { provider: model.provider, modelId: model.id } };
}

async function directory(): Promise<string> {
	const result = await mkdtemp(join(tmpdir(), "pi-durable-subagents-package-")); directories.push(result);

 return result;
}

function openOptions(storage: Storage, modelSetupResult: ReturnType<typeof modelSetup>, extra: Array<Extension> = []) {
	return {
		storage,
		models: modelSetupResult.models,
		rootAgent: { model: modelSetupResult.modelRef },
		env: (target: { cwd?: string }) => new NodeExecutionEnv({ cwd: target.cwd ?? process.cwd() }),
		extensions: extra,
	};
}

describe("independent Durable managed-agent runtime package", () => {
	it("owns the Harness/root and storage, preserves CodingTools default, and selects extra extensions per agent", async () => {
		const path = join(await directory(), "runtime.sqlite");
		const storage = await openNodeSqliteStorage(path);
		const closeStorage = vi.spyOn(storage, "close");
		const setup = modelSetup(["Default agent finished.", "Selected agent finished."]);
		const extra: Extension = { name: "host-extra", tools: [] };
		const runtime = await openManagedAgentRuntime(openOptions(storage, setup, [extra]));

		try {
			expect(runtime.root).toBeDefined();
			expect(runtime.harness).toBeDefined();
			const first = await runtime.service.spawn({ name: "default-tools", message: "Test defaults." });
			const firstConversation = await runtime.harness.conversation(first.conversationId, BACKGROUND_CONTEXT);
			expect((await firstConversation?.agent(BACKGROUND_CONTEXT))?.extensions.map(({ name }) => name)).toEqual(["coding-tools"]);

			const selected = await runtime.service.spawn({ name: "selected-tools", message: "Test selected extensions.",
				config: { extensions: [runtime.extensions.codingTools, runtime.extensions.codeMode, extra] } });

			const selectedConversation = await runtime.harness.conversation(selected.conversationId, BACKGROUND_CONTEXT);
			expect((await selectedConversation?.agent(BACKGROUND_CONTEXT))?.extensions.map(({ name }) => name))
				.toEqual(["coding-tools", "codemode", "host-extra"]);
			await Promise.all([
				runtime.harness.waitForTask(first.reporterTaskId, BACKGROUND_CONTEXT),
				runtime.harness.waitForTask(selected.reporterTaskId, BACKGROUND_CONTEXT),
			]);
			const activity = await runtime.service.activityAgents();
			expect(activity.find(({ name }) => name === first.name)).toMatchObject({
				workOrder: first.reporterTaskId, workStart: expect.any(Number), workKey: expect.any(String),
			});
			const firstEntries = await firstConversation!.entries({ order: "ascending" }, 20, undefined, BACKGROUND_CONTEXT);
			expect(activity.find(({ name }) => name === first.name)?.workStart)
				.toBe(firstEntries.items.find(UserEntry.is)?.id);
			const state = await runtime.harness.snapshot(ManagedAgentsDoc, runtime.root.id, BACKGROUND_CONTEXT);
			expect(state).toBeDefined();
			expect(state).not.toHaveProperty("herdrPaneCreationPending");
			expect(Object.values(state!.agents)[0]).not.toHaveProperty("herdrTarget");
			expect(Object.values(state!.agents)[0]).not.toHaveProperty("presetId");
			expect(Object.values(state!.agents)[0]).not.toHaveProperty("inheritModel");
		} finally { await runtime.close(); }

		expect(closeStorage).toHaveBeenCalledTimes(1);
	});

	it("waits for reports by accepted request without changing acknowledgement or delivery semantics", async () => {
		const path = join(await directory(), "awaitable-reports.sqlite");
		const setup = modelSetup(["First managed report.", "Second managed report.", "Follow-up managed report."]);
		const runtime = await openManagedAgentRuntime(openOptions(await openNodeSqliteStorage(path), setup));

		try {
			const first = await runtime.service.spawn({ name: "first-request", message: "First request." });
			const second = await runtime.service.spawn({ name: "second-request", message: "Second request." });
			const followUp = await runtime.service.send(first.name, "Follow-up request.");

			// These existing APIs still return only their asynchronous acceptance acknowledgements.
			expect(Object.keys(first).sort()).toEqual(["conversationId", "kind", "name", "reporterTaskId"]);
			expect(Object.keys(second).sort()).toEqual(["conversationId", "kind", "name", "reporterTaskId"]);
			expect(Object.keys(followUp).sort()).toEqual(["conversationId", "kind", "reporterTaskId", "requestId"]);

			const requests = [first, second, followUp];

			const expectedReportIds = await Promise.all(requests.map(async ({ reporterTaskId }) => {
				const task = await runtime.harness.getTask(reporterTaskId, BACKGROUND_CONTEXT);

				return task !== undefined && hasReportId(task.input) ? task.input.reportId : undefined;
			}));

			const reports = await Promise.all(requests.map((request) => runtime.service.waitForReport(request)));
			expect(reports.map((report) => report?.id)).toEqual(expectedReportIds);
			expect(reports.map((report) => report?.agentName)).toEqual([first.name, second.name, first.name]);
			expect(reports.every((report) => report?.delivered === false)).toBe(true);
			expect(await runtime.service.pendingReports()).toHaveLength(3);
			expect(await runtime.service.status(first.name)).toMatchObject({ incomingCount: 2, outgoingCount: 0 });

			await runtime.service.markReportDelivered(reports[0]!.id);
			expect((await runtime.service.pendingReports()).map(({ id }) => id)).not.toContain(reports[0]!.id);
			expect(await runtime.service.status(first.name)).toMatchObject({ outgoingCount: 1 });
		} finally { await runtime.close(); }
	});

	it("keeps private one-shot requests out of managed-agent lookup and ordinary report delivery", async () => {
		const runtime = await openManagedAgentRuntime(openOptions(await openNodeSqliteStorage(join(await directory(), "private-requests.sqlite")),
			modelSetup(["Private workflow report.", "Ordinary managed report."])));

		try {
			const ordinary = await runtime.service.spawn({ name: "same-as-workflow-label", message: "Ordinary work." });
			const privateRequest = await runtime.service.spawnPrivate({ message: "Private work." });
			const privateTask = await runtime.harness.getTask(privateRequest.reporterTaskId, BACKGROUND_CONTEXT);

			if (privateTask === undefined || !hasAgentName(privateTask.input)) {throw new Error("Private request reporter input was unavailable.");}

			const privateName = privateTask.input.agentName;

			const [ordinaryResult, privateResult] = await Promise.all([
				runtime.service.waitForReport(ordinary),
				runtime.service.waitForReport(privateRequest),
			]);

			expect(ordinaryResult).toMatchObject({ agentName: "same-as-workflow-label", requestOwner: null });

			expect(privateResult).toMatchObject({ kind: "report", report: { agentName: privateName, requestOwner: "workflow" } });

			await expect(runtime.service.waitForReport({ ...privateRequest, conversationId: ordinary.conversationId }))
				.rejects.toThrow(/not an accepted managed-agent request/);
			await expect(runtime.service.waitForReport({ kind: "spawn", conversationId: privateRequest.conversationId,
				reporterTaskId: privateRequest.reporterTaskId, name: "ordinary" }))
				.rejects.toThrow(/not an accepted managed-agent request/);

			expect(await runtime.service.list()).toHaveLength(1);
			expect(await runtime.service.status("same-as-workflow-label")).toMatchObject({ name: "same-as-workflow-label" });
			await expect(runtime.service.status(privateName)).rejects.toThrow(/No managed agent/);
			await expect(runtime.service.send(privateName, "No ordinary follow-up.")).rejects.toThrow(/No managed agent/);
			const ordinarilyPending = await runtime.service.pendingReports();
			expect(ordinarilyPending).toHaveLength(1);
			expect(ordinarilyPending[0]?.agentName).toBe("same-as-workflow-label");
			expect(ordinarilyPending[0]?.requestOwner).not.toBe("workflow");
			const state = await runtime.harness.snapshot(ManagedAgentsDoc, runtime.root.id, BACKGROUND_CONTEXT);
			expect(state?.agents).toHaveProperty("same-as-workflow-label");
			expect(Object.keys(state?.agents ?? {})).not.toContain(privateName);
			expect(state?.workflowPrivateConversations).toContain(privateRequest.conversationId);
			expect(Object.values(state?.reports ?? {})).toEqual(expect.arrayContaining([
				expect.objectContaining({ agentName: privateName, requestOwner: "workflow", delivered: false }),
			]));
		} finally { await runtime.close(); }
	});

	it("cancels only the private request handle without stopping ordinary managed work", async () => {
		const runtime = await openManagedAgentRuntime(openOptions(await openNodeSqliteStorage(join(await directory(), "cancel-private.sqlite")),
			modelSetup(["Private response that should be cancelled.", "Ordinary response survives."])));

		try {
			const ordinary = await runtime.service.spawn({ name: "ordinary-survivor", message: "Keep working." });
			const privateRequest = await runtime.service.spawnPrivate({ message: "Cancel this one-shot request." });
			await runtime.service.cancelPrivate(privateRequest);

			await expect(runtime.service.waitForReport(privateRequest)).resolves.toEqual({ kind: "no_report" });
			await expect(runtime.service.waitForReport(ordinary)).resolves.toMatchObject({ agentName: "ordinary-survivor", requestOwner: null });
			expect((await runtime.service.list()).map(({ name }) => name)).toEqual(["ordinary-survivor"]);
		} finally { await runtime.close(); }
	});

	it("propagates a faulted reporter outcome instead of returning no report", async () => {
		const FaultingReporter = defineTask<{ reportId: string }, { phase: "fault" }, null>({
			name: "test.faulting-reporter",
			version: 1,
			initial: () => ({ phase: "fault" }),
			phases: { fault: async () => { throw new Error("injected reporter fault"); } },
			abort: async (_task, runtime, context) => {
				await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
			},
		});

		const extension: Extension = { name: "faulting-reporter", tools: [], tasks: [FaultingReporter] };

		const runtime = await openManagedAgentRuntime(openOptions(await openNodeSqliteStorage(join(await directory(), "fault.sqlite")),
			modelSetup(), [extension]));

		try {
			const reporterTaskId = await runtime.root.commit((tx) => tx.createTask(FaultingReporter, { reportId: "report-id" }, {
				ownership: { kind: "conversation" }, background: true,
			}), BACKGROUND_CONTEXT);

			await expect(runtime.service.waitForReport({
				kind: "spawn", name: "faulting", conversationId: runtime.root.id, reporterTaskId,
			})).rejects.toMatchObject({
				code: "managed_agent_runtime_failure", message: expect.stringContaining("injected reporter fault"),
			});
		} finally { await runtime.close(); }
	});

	it("recovers stable pending report IDs and supports explicit idempotent acknowledgement", async () => {
		const path = join(await directory(), "reports.sqlite");
		const setup = modelSetup(["A durable report."]);
		const storage = await openNodeSqliteStorage(path);
		const firstRuntime = await openManagedAgentRuntime(openOptions(storage, setup));
		const spawned = await firstRuntime.service.spawn({ name: "reporter", message: "Do useful work." });
		await firstRuntime.harness.waitForTask(spawned.reporterTaskId, BACKGROUND_CONTEXT);
		const pendingBeforeRestart = await firstRuntime.service.pendingReports();
		expect(pendingBeforeRestart).toHaveLength(1);
		const stableId = pendingBeforeRestart[0].id;
		await firstRuntime.close();

		const resumed = await openManagedAgentRuntime(openOptions(await openNodeSqliteStorage(path), setup));

		try {
			const recovered = await resumed.service.pendingReports();
			expect(recovered.map(({ id }) => id)).toEqual([stableId]);
			await resumed.service.markReportDelivered(stableId);
			await resumed.service.markReportDelivered(stableId);
			expect(await resumed.service.pendingReports()).toEqual([]);
			expect(await resumed.service.status("reporter")).toMatchObject({ outgoingCount: 1 });
		} finally { await resumed.close(); }
	});

	it("closes transferred storage once when validation fails before Harness construction", async () => {
		const storage = new MemoryStorage();
		const closeStorage = vi.spyOn(storage, "close");
		await expect(openManagedAgentRuntime(openOptions(storage, modelSetup(), [{ name: "coding-tools" }])))
			.rejects.toThrow(/reserved or duplicated/);
		expect(closeStorage).toHaveBeenCalledTimes(1);
	});

	it("closes transferred storage once when Harness.open already closed it after an internal failure", async () => {
		const storage = new MemoryStorage();
		const closeStorage = vi.spyOn(storage, "close");
		const failOpenTasks = vi.fn(async () => { throw new Error("injected scheduler-open failure"); });

		const failingStorage = storage;
		vi.spyOn(failingStorage, "scanTasks").mockImplementation(failOpenTasks);

		await expect(openManagedAgentRuntime(openOptions(failingStorage, modelSetup())))
			.rejects.toThrow(/injected scheduler-open failure/);
		expect(failOpenTasks).toHaveBeenCalledOnce();
		expect(closeStorage).toHaveBeenCalledTimes(1);
	});

	it("explicitly rejects v1 documents without migration or parallel v2 initialization and cleans acquired resources", async () => {
		interface LegacyState extends JsonObject { agents: Record<string, JsonValue>; reports: Record<string, JsonValue>; herdrPaneCreationPending: boolean }

		const legacyDoc = defineDoc<LegacyState>({
			kind: "app.durable-subagents", version: 1, scope: "conversation", history: "latest", fork: "initial",
			checkpointWhen: () => false, initial: () => ({ agents: {}, reports: {}, herdrPaneCreationPending: false }),
		});

		const path = join(await directory(), "legacy.sqlite");
		const setup = modelSetup();
		const firstStorage = await openNodeSqliteStorage(path);
		const registry = createRegistry(); registry.install(CodingTools);

		const legacyHarness = await Harness.open(firstStorage, { models: setup.models, registry, settings: { extensions: [CodingTools] },
			env: (target) => new NodeExecutionEnv({ cwd: target.cwd ?? process.cwd() }) }, BACKGROUND_CONTEXT);

		const legacyRoot = await legacyHarness.root(BACKGROUND_CONTEXT, { agent: { model: setup.modelRef, extensions: [CodingTools] } });
		await legacyRoot.commit(async (tx) => { await tx.doc(legacyDoc, legacyRoot.id); }, BACKGROUND_CONTEXT);
		const legacyRootId = legacyRoot.id;
		await legacyHarness.close(BACKGROUND_CONTEXT);

		const sandboxClose = vi.spyOn(CodemodeSandbox.prototype, "close");
		const rejectedStorage = await openNodeSqliteStorage(path);
		const storageClose = vi.spyOn(rejectedStorage, "close");
		await expect(openManagedAgentRuntime(openOptions(rejectedStorage, setup))).rejects.toThrow(/version 1.*does not migrate v1 state/i);
		expect(storageClose).toHaveBeenCalledTimes(1);
		expect(sandboxClose).toHaveBeenCalledTimes(1);
		sandboxClose.mockRestore();

		const inspect = await openNodeSqliteStorage(path);

		try {
			const record = await inspect.findDocument({ kind: "app.durable-subagents", scope: { kind: "conversation", conversationId: legacyRootId } }, "current", BACKGROUND_CONTEXT);
			expect(record).toBeDefined();
			const document = await inspect.document(record!.id, "current", BACKGROUND_CONTEXT);
			expect(document?.version).toBe(1);
		} finally { await inspect.close(BACKGROUND_CONTEXT); }
	});
});
