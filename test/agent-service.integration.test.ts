import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, AssistantEntry, createRegistry, defineTask, LiveDoc, UserEntry, Harness, ToolResultEntry, UsageDoc } from '@earendil-works/pi-durable';
import type { ModelRef, Extension } from '@earendil-works/pi-durable';
import type { Skill } from "@earendil-works/pi-coding-agent";
import { loadSkillsFromDir } from "@earendil-works/pi-coding-agent";
import { createDurableToolsExtension } from "@ghita-m/pi-durable-tools";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { InMemoryTelemetryContext } from '@earendil-works/pi-telemetry';
import type { TelemetryContext } from '@earendil-works/pi-telemetry';
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentService } from "../src/agent-service.ts";
import { ToolRegistry } from "../src/tool-registry.ts";
import { runAvailableWorkflow } from "../src/workflows/index.ts";
import { createDurableWorkflowBackend } from "../src/workflows/durable-adapter.ts";
import type { AgentPreset, PresetCatalog } from "../src/presets.ts";
import { PiManagedAgentsDoc, SubagentsDoc } from "../src/agent-state.ts";
import { SubagentTasksExtension } from "../src/tasks.ts";
import { createManagedAgentToolsExtension, readManagedAgentExecutionPolicy } from "../src/managed-agent-policy.ts";
import type { ManagedAgentExecutionPolicy } from "../src/managed-agent-policy.ts";

const directories: Array<string> = [];
const openHarnesses: Array<Harness> = [];
const codemodeSandboxes: Array<CodemodeSandbox> = [];

function usage(input: number, cost: number) {
	return {
		input,
		output: 2,
		cacheRead: 3,
		cacheWrite: 4,
		totalTokens: input + 9,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
	};
}

afterEach(async () => {
	await Promise.all(openHarnesses.splice(0).map((harness) => harness.close(BACKGROUND_CONTEXT)));
	await Promise.all(codemodeSandboxes.splice(0).map((sandbox) => sandbox.close()));
	await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function fixtureToolExtension(extensionName: string, toolName: string): Extension {
	const template = CodingTools.tools?.[0];

	if (template === undefined) {throw new Error("Coding Tools fixture registration is unavailable.");}

	return { name: extensionName, tools: [{ ...template, name: toolName }] };
}

async function setup(
	responses: Array<string>,
	tokensPerSecond = 100_000,
	presets: PresetCatalog = { entries: new Map(), valid: new Map() },
	telemetry?: TelemetryContext,
	codemodeExtension?: Extension,
	publicToolsExtension?: Extension,
	skills: ReadonlyArray<Skill> = [],
	scriptedResponses?: Array<AssistantMessage>,
	executionPolicy: ManagedAgentExecutionPolicy = readManagedAgentExecutionPolicy(undefined),
) {
	const directory = await mkdtemp(join(tmpdir(), "durable-subagents-integration-"));
	directories.push(directory);

	const faux = fauxProvider({
		tokensPerSecond,
		tokenSize: { min: 1, max: 1 },
		models: [{ id: "faux-parent" }, { id: "faux-pinned" }, { id: "faux-new-parent" }],
	});

	faux.setResponses(scriptedResponses ?? responses.map((text) => fauxAssistantMessage(text)));
	const models = createModels();
	models.setProvider(faux.provider);
	const durableRegistry = createRegistry();
	const managedAgentToolsExtension = createManagedAgentToolsExtension(executionPolicy);
	durableRegistry.install(CodingTools);
	durableRegistry.install(managedAgentToolsExtension);

	if (codemodeExtension !== undefined) {durableRegistry.install(codemodeExtension);}

	if (publicToolsExtension !== undefined) {durableRegistry.install(publicToolsExtension);}

	durableRegistry.install(SubagentTasksExtension);
	const cwd = process.cwd();

	const storage = await openNodeSqliteStorage(join(directory, "session.sqlite"));

	const harness = telemetry === undefined
		? await Harness.open(storage, {
			models,
			registry: durableRegistry,
			settings: { extensions: [CodingTools] },
			env: (target) => new NodeExecutionEnv({ cwd: target.cwd ?? cwd }),
		}, BACKGROUND_CONTEXT)
		: await Harness.open(storage, {
			models,
			registry: durableRegistry,
			telemetry,
			settings: { extensions: [CodingTools] },
			env: (target) => new NodeExecutionEnv({ cwd: target.cwd ?? cwd }),
		}, BACKGROUND_CONTEXT);

	openHarnesses.push(harness);
	const model = faux.getModel();
	const parentModel: ModelRef = { provider: model.provider, modelId: model.id };

	const root = await harness.root(BACKGROUND_CONTEXT, {
		agent: { model: parentModel, thinkingLevel: "off", extensions: [CodingTools] },
	});

	await root.commit(async (tx) => {
		await tx.doc(SubagentsDoc, root.id);
	}, BACKGROUND_CONTEXT);

	const runtime = await ModelRuntime.create({ refreshOnCreate: false, modelsPath: null });

	const modelRegistry = new ModelRegistry(runtime);
	modelRegistry.registerProvider(faux.provider);



	const find = vi.spyOn(modelRegistry, "find").mockImplementation((provider: string, modelId: string) =>
		provider === model.provider ? faux.getModel(modelId) : undefined,
	);

	const hasConfiguredAuth = vi.spyOn(modelRegistry, "hasConfiguredAuth").mockReturnValue(true);

	const service = new AgentService({
		harness,
		root,
		cwd,
		presets,
		modelRegistry,
		parentModel,
		parentThinking: "off",
		telemetry,
		codemodeExtension,
		toolRegistry: new ToolRegistry([CodingTools, ...(publicToolsExtension === undefined ? [] : [publicToolsExtension])]),
		skills,
		executionPolicy,
		managedAgentToolsExtension,
	});

	harness.resume();

	return { service, harness, root, modelRegistry, find, hasConfiguredAuth, model, directory, faux, models, durableRegistry, cwd, parentModel, presets, executionPolicy, managedAgentToolsExtension };
}

describe("AgentService durable lifecycle", () => {
	it("persists the per-root pane creation guard and keeps unchanged reads/writes silent", async () => {
		const { service, harness, root } = await setup([]);
		expect(await service.herdrPaneCreationPending()).toBe(false);
		await root.commit(async (tx) => {
			const state = await tx.doc(SubagentsDoc, root.id);
			// SAFETY: Preserve the validated boundary type for this assertion.
			delete state.herdrPaneCreationPending;
		}, BACKGROUND_CONTEXT);
		expect(await service.herdrPaneCreationPending()).toBe(false);
		await root.commit(async (tx) => {
			(await tx.doc(SubagentsDoc, root.id)).herdrPaneCreationPending = null;
		}, BACKGROUND_CONTEXT);
		expect(await service.herdrPaneCreationPending()).toBe(false);
		await service.setHerdrPaneCreationPending(true);
		expect(await service.herdrPaneCreationPending()).toBe(true);
		await expect(harness.snapshot(PiManagedAgentsDoc, root.id, BACKGROUND_CONTEXT))
			.resolves.toMatchObject({ herdrPaneCreationPending: true });
		const advance = vi.fn();
		const observation = await harness.observeDoc(PiManagedAgentsDoc, root.id, { advance, end: () => undefined }, BACKGROUND_CONTEXT);

		try {
			for (let index = 0; index < 3; index++) {
				expect(await service.herdrPaneCreationPending()).toBe(true);
				await service.setHerdrPaneCreationPending(true);
				await service.herdrDisplayAgents();
			}

			expect(advance).not.toHaveBeenCalled();
			await service.setHerdrPaneCreationPending(false);
			expect(await service.herdrPaneCreationPending()).toBe(false);
			expect(advance).toHaveBeenCalledTimes(1);
			await service.setHerdrPaneCreationPending(false);
			expect(advance).toHaveBeenCalledTimes(1);
		} finally {
			observation?.detach();
		}
	});

	it("atomically completes pane creation with its target and resets output versions only on reassignment", async () => {
		const { service, harness, root } = await setup(["Done."]);
		const spawned = await service.spawn("pane-owner", undefined, "Finish.");
		await harness.waitForTask(spawned.reporterTaskId, BACKGROUND_CONTEXT);
		await service.setHerdrPaneCreationPending(true);
		await service.setHerdrOutputVersion("pane-owner", 17);
		const target = { tabId: "tab", paneId: "first-pane" };
		const observed: Array<unknown> = [];

		const observation = await harness.observeDoc(PiManagedAgentsDoc, root.id, {
			advance: (call) => { if (call.kind === "value") {observed.push(call.value);} },
			end: () => undefined,
		}, BACKGROUND_CONTEXT);

		try {
			await service.setHerdrTarget("pane-owner", target, true);
			expect(observed).toHaveLength(1);
			expect(observed[0]).toMatchObject({
				herdrPaneCreationPending: false,
				agents: { "pane-owner": { herdrTarget: target, herdrOutputVersion: null } },
			});
		} finally {
			observation?.detach();
		}

		await service.setHerdrOutputVersion("pane-owner", 18);
		await service.setHerdrDisplayedWorkKey("pane-owner", "work-period-1");
		await service.setHerdrDisplayedProjection("pane-owner", "projection-identity");
		await service.setHerdrTarget("pane-owner", { ...target });
		expect(await service.herdrOutputVersion("pane-owner")).toBe(18);
		expect(await service.herdrDisplayedWorkKey("pane-owner")).toBe("work-period-1");
		expect(await service.herdrDisplayedProjection("pane-owner")).toBe("projection-identity");
		await service.setHerdrOutputVersion("pane-owner", 0);
		expect(await service.herdrDisplayedWorkKey("pane-owner")).toBeUndefined();
		expect(await service.herdrDisplayedProjection("pane-owner")).toBeUndefined();
		await service.setHerdrDisplayedWorkKey("pane-owner", "stale-period");
		await service.setHerdrPaneCreationPending(true);
		await service.setHerdrTarget("pane-owner", { tabId: "tab", paneId: "replacement-pane" });
		expect(await service.herdrOutputVersion("pane-owner")).toBeUndefined();
		expect(await service.herdrDisplayedWorkKey("pane-owner")).toBeUndefined();
		expect(await service.herdrPaneCreationPending()).toBe(true);
		await service.setHerdrOutputVersion("pane-owner", 19);
		await service.setHerdrTarget("pane-owner", { tabId: "moved-tab", paneId: "replacement-pane" });
		expect(await service.herdrOutputVersion("pane-owner")).toBeUndefined();
		await service.setHerdrTarget("pane-owner", undefined, true);
		expect(await service.herdrPaneCreationPending()).toBe(true);
		await expect(service.setHerdrTarget("missing-agent", target, true)).rejects.toThrow(/No managed agent/);
		expect(await service.herdrPaneCreationPending()).toBe(true);
	});

	it("orders new work by durable acceptance rather than registry insertion and leaves unchanged polls silent", async () => {
		const { service, harness, root, faux } = await setup(["Initial first.", "Initial second."]);
		const first = await service.spawn("first-registered", undefined, "Initial task.");
		await harness.waitForTask(first.reporterTaskId, BACKGROUND_CONTEXT);
		const second = await service.spawn("second-registered", undefined, "Initial task.");
		await harness.waitForTask(second.reporterTaskId, BACKGROUND_CONTEXT);
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 2" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 2" }), { stopReason: "toolUse" }),
		]);
		const secondWork = await service.send("second-registered", "Accepted first.");
		const firstWork = await service.send("first-registered", "Accepted second.");
		const summaries = await service.herdrDisplayAgents();
		expect(summaries.map(({ name }) => name)).toEqual(["first-registered", "second-registered"]);
		expect(summaries.map(({ workOrder }) => workOrder)).toEqual([firstWork.reporterTaskId, secondWork.reporterTaskId]);
		expect([...summaries].sort((a, b) => a.workOrder - b.workOrder).map(({ name }) => name))
			.toEqual(["second-registered", "first-registered"]);
		await vi.waitFor(async () => {
			expect((await service.herdrDisplayAgents()).every(({ workStart }) => workStart !== undefined)).toBe(true);
		});
		const advance = vi.fn();
		const observation = await harness.observeDoc(SubagentsDoc, root.id, { advance, end: () => undefined }, BACKGROUND_CONTEXT);

		try {
			for (let index = 0; index < 3; index++) {await service.herdrDisplayAgents();}

			expect(advance).not.toHaveBeenCalled();
		} finally {
			observation?.detach();
		}

		await service.stopAll();
	});

	it("tracks undisplayed queued work, multiple steers, replay periods, and report-only idle", async () => {
		const { service, harness, root, faux } = await setup([], 100_000);
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 1; printf ready" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Done with the shared work."),
		]);
		const first = await service.spawn("display-worker", undefined, "Begin work.");
		const accepted = (await service.herdrDisplayAgents())[0];
		expect(accepted).toMatchObject({ name: "display-worker", conversationId: first.conversationId, active: true });
		expect(accepted.workKey).toEqual(expect.any(String));
		expect(await service.herdrAgents()).toEqual([]);
		const child = (await harness.conversation(first.conversationId, BACKGROUND_CONTEXT))!;
		await vi.waitFor(async () => {
			const live = await harness.snapshot(LiveDoc, child.id, BACKGROUND_CONTEXT);
			expect(live?.tools?.length).toBe(1);
		});
		const running = (await service.herdrDisplayAgents())[0];
		const inputs = (await child.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT)).items.filter(UserEntry.is);
		expect(running.workStart).toBe(inputs[0].id);
		expect(running.workKey).toBe(accepted.workKey);
		expect(running.workOrder).toBe(first.reporterTaskId);

		const steers = await Promise.all([
			service.send("display-worker", "First steer."),
			service.send("display-worker", "Second steer."),
		]);

		expect((await service.herdrDisplayAgents())[0]).toEqual(running);
		await Promise.all([first, ...steers].map(({ reporterTaskId }) => harness.waitForTask(reporterTaskId, BACKGROUND_CONTEXT)));
		expect(await service.pendingReports()).toHaveLength(3);
		expect((await service.herdrDisplayAgents())[0]).toEqual({ ...running, active: false });

		faux.setResponses([fauxAssistantMessage("x".repeat(500))]);
		const next = await service.send("display-worker", "A new work period.");
		await vi.waitFor(async () => {
			const summary = (await service.herdrDisplayAgents())[0];
			expect(summary.workKey).not.toBe(running.workKey);
			expect(summary.workStart).toBeGreaterThan(running.workStart!);
		});
		await service.stop("display-worker");
		await harness.waitForTask(next.reporterTaskId, BACKGROUND_CONTEXT);
		expect((await service.herdrDisplayAgents())[0]?.active).toBe(false);
		await expect(harness.snapshot(SubagentsDoc, root.id, BACKGROUND_CONTEXT)).resolves.toMatchObject({
			agents: { "display-worker": { workReporterTaskIds: [next.reporterTaskId] } },
		});
	}, 10_000);

	it("migrates active legacy markers from the run, then retains them after stop", async () => {
		const { service, harness, root } = await setup(["x".repeat(500)], 1);
		const spawned = await service.spawn("legacy-display", undefined, "Legacy running work.");
		await vi.waitFor(async () => expect((await service.status("legacy-display")).active).toBe(true));
		const live = await harness.snapshot(LiveDoc, spawned.conversationId, BACKGROUND_CONTEXT);
		await root.commit(async (tx) => {
			const agent = (await tx.doc(SubagentsDoc, root.id)).agents["legacy-display"];

			for (const field of ["workKey", "workStart", "workReporterTaskIds"]) {delete agent[field];}
		}, BACKGROUND_CONTEXT);
		const migrated = (await service.herdrDisplayAgents())[0];
		expect(migrated).toMatchObject({ active: true, workStart: live!.run!.first });
		expect(migrated.workKey).toMatch(/^legacy:/);
		expect(migrated.workOrder).toBe(spawned.reporterTaskId);
		expect((await service.herdrDisplayAgents())[0]).toEqual(migrated);
		await service.stop("legacy-display");
		await harness.waitForTask(spawned.reporterTaskId, BACKGROUND_CONTEXT);
		expect((await service.herdrDisplayAgents())[0]).toEqual({ ...migrated, active: false });
	});

	it("does not mistake a live report-only task for queued input, and clears pane metadata", async () => {
		const { service, harness, root, durableRegistry } = await setup(["Finished."]);
		const spawned = await service.spawn("report-only", undefined, "Finish this request.");
		await harness.waitForTask(spawned.reporterTaskId, BACKGROUND_CONTEXT);
		const original = (await harness.getTask(spawned.reporterTaskId, BACKGROUND_CONTEXT))!;

		// Simulate a reporter paused after submission settlement but before its terminal commit.
		const WaitingReporter = defineTask<typeof original.input, { phase: "wait" }, null>({
			name: "test.report-only",
			version: 1,
			initial: () => ({ phase: "wait" }),
			phases: { wait: (_task, runtime, context) => runtime.commit(() => ({
				status: "sleeping", until: Date.now() + 60_000, checkpoint: { phase: "wait" },
			}), context) },
			abort: (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
		});

		durableRegistry.install({ name: "test.report-only", tasks: [WaitingReporter] });
		await root.commit(async (tx) => {
			const state = await tx.doc(SubagentsDoc, root.id);
			const taskId = await tx.createTask(WaitingReporter, original.input, { ownership: { kind: "conversation" }, background: true });
			state.agents["report-only"].workReporterTaskIds!.push(taskId);
			state.agents["report-only"].reporterTaskIds.push(taskId);
		}, BACKGROUND_CONTEXT);
		expect((await service.herdrDisplayAgents())[0]?.active).toBe(false);
		expect(await service.pendingReports()).toHaveLength(1);
		await service.setHerdrTarget("report-only", { tabId: "tab", paneId: "pane" });
		await service.setHerdrOutputVersion("report-only", 42);
		await service.setHerdrTarget("report-only", undefined);
		expect(await service.herdrTarget("report-only")).toBeUndefined();
		expect(await service.herdrOutputVersion("report-only")).toBeUndefined();
		expect(await service.herdrAgents()).toEqual([]);
		expect(await service.herdrDisplayAgents()).toHaveLength(1);

		// An accepted request still waiting to submit is eligible even with no child run.
		const queuedTaskId = await root.commit(async (tx) => {
			const state = await tx.doc(SubagentsDoc, root.id);

			const taskId = await tx.createTask(WaitingReporter, { requestId: "not-submitted-yet" }, {
				ownership: { kind: "conversation" }, background: true,
			});

			state.agents["report-only"].workReporterTaskIds!.push(taskId);

			return taskId;
		}, BACKGROUND_CONTEXT);

		expect((await service.herdrDisplayAgents())[0]?.active).toBe(true);
		await harness.abortTask(queuedTaskId, BACKGROUND_CONTEXT);
		await harness.waitForTask(queuedTaskId, BACKGROUND_CONTEXT);
		expect((await service.herdrDisplayAgents())[0]?.active).toBe(false);
	});

	it("bounds named and workflow-private runs and settles timeout/turn-limit reports", async () => {
		const preset: AgentPreset = {
			id: "bounded",
			description: "A preset with an explicit run bound.",
			instructions: "Use the available tools and report the result.",
			tools: ["read", "bash"],
			maxTurns: 1,
		};

		const presets: PresetCatalog = { entries: new Map([[preset.id, { preset }]]), valid: new Map([[preset.id, preset]]) };
		const executionPolicy: ManagedAgentExecutionPolicy = { maxTurns: 9, bashTimeoutSeconds: 0.1, bashMaxTimeoutSeconds: 0.2 };
		const { service, harness, root, faux, directory } = await setup([], 100_000, presets, undefined, undefined, undefined, [], undefined, executionPolicy);

		expect((await root.agent(BACKGROUND_CONTEXT))?.maxTurns).toBeUndefined();
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 5 & echo childpid=$!; wait", timeout: 120_000 }), { stopReason: "toolUse" }),
			fauxAssistantMessage("This answer must not be requested after turn_limit."),
		]);
		const named = await service.spawn("bounded-named", preset.id, "Run a Bash command that cannot finish quickly.");
		await harness.waitForTask(named.reporterTaskId, BACKGROUND_CONTEXT);
		expect(await harness.snapshot(AgentDoc, named.conversationId, BACKGROUND_CONTEXT)).toMatchObject({ maxTurns: 1 });
		expect(await service.waitForReport(named)).toMatchObject({ text: "The request ended without an answer (turn_limit)." });
		const namedConversation = await harness.conversation(named.conversationId, BACKGROUND_CONTEXT);
		const namedEntries = await namedConversation?.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT);
		const bashResult = namedEntries?.items.find(ToolResultEntry.is)?.model?.[0];

		const bashResultText = bashResult?.role === "toolResult"
			? bashResult.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n")
			: "";

		expect(bashResult?.role === "toolResult" && bashResult.isError).toBe(true);
		expect(bashResultText).toContain("Command timed out after 0.2 seconds");
		const childPid = Number(bashResultText.match(/childpid=(\d+)/)?.[1]);
		expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
		expect(() => process.kill(childPid, 0)).toThrow();

		const projectDirectory = join(directory, "workflow-project");
		const agentDirectory = join(directory, "workflow-agent");
		const workflowDirectory = join(projectDirectory, ".agents", "workflows");
		await mkdir(workflowDirectory, { recursive: true });
		await mkdir(agentDirectory, { recursive: true });
		await writeFile(join(workflowDirectory, "bounded.js"), [
			"export default defineWorkflow({",
			"  name: 'bounded-workflow', description: 'Wait for a bounded private run.',",
			"  run(_input, ctx) { return ctx.agent('Bound the private request.', { presetId: 'bounded', label: 'bounded worker' }); },",
			"});",
		].join("\n"), "utf8");
		await writeFile(join(agentDirectory, "project-workflow-trust.json"), JSON.stringify({
			version: 1,
			projects: { [projectDirectory]: "trusted" },
		}), "utf8");

		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("read", { path: "README.md" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("This private answer must not be requested after turn_limit."),
		]);

		const outcome = await runAvailableWorkflow({
			cwd: projectDirectory,
			agentDirectory,
			globalWorkflowDirectory: join(agentDirectory, "workflows"),
			host: { backend: createDurableWorkflowBackend(service) },
			workflowName: "bounded-workflow",
		});

		expect(JSON.stringify(outcome.result)).toContain("turn_limit");
		const privateConversationId = (await harness.snapshot(SubagentsDoc, root.id, BACKGROUND_CONTEXT))?.workflowPrivateConversations?.at(-1);
		expect(privateConversationId).toBeDefined();

		if (privateConversationId !== undefined) {
			expect(await harness.snapshot(AgentDoc, privateConversationId, BACKGROUND_CONTEXT)).toMatchObject({ maxTurns: 1 });
		}
	});

	it("captures request-local tool activity when a child submission ends unanswered", async () => {
		const telemetry = new InMemoryTelemetryContext();
		const { service, harness, faux, directory } = await setup([], 100_000, { entries: new Map(), valid: new Map() }, telemetry);
		const file = join(directory, "partial-tool-output.txt");
		await writeFile(file, "tool output before model failure", "utf8");
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("read", { path: file }), { stopReason: "toolUse" }),
			fauxAssistantMessage("synthetic provider failure", { stopReason: "error", errorMessage: "synthetic provider failure" }),
		]);

		const spawned = await service.spawn("failing-worker", undefined, "Read the file, then summarize it.");
		await harness.waitForTask(spawned.reporterTaskId, BACKGROUND_CONTEXT);
		expect((await service.herdrDisplayAgents())[0]).toMatchObject({ active: false, workStart: expect.any(Number) });

		const executionSpan = telemetry.getSpans().find((span) =>
			span.name === "durable_subagents.execution"
			&& span.attributes["managed_agent.task.text"] === "Read the file, then summarize it.",
		);

		const events = executionSpan?.events ?? [];
		expect(events.map((event) => event.name)).toEqual([
			"managed_agent.user_message",
			"managed_agent.tool_call",
			"managed_agent.tool_result",
			"managed_agent.assistant_response",
			"managed_agent.execution_unanswered",
			"managed_agent.report_created",
		]);
		expect(events.find((event) => event.name === "managed_agent.execution_unanswered")?.attributes[
			"managed_agent.execution.reason"
		]).toBe("model_error");
		expect(events.find((event) => event.name === "managed_agent.tool_result")?.attributes["tool.output"])
			.toContain("tool output before model failure");
		expect(events.find((event) => event.name === "managed_agent.report_created")?.attributes["managed_agent.report.text"])
			.toContain("ended without an answer (model_error)");
	});

	it("correlates managed requests with child model/tool payloads and report creation", async () => {
		const telemetry = new InMemoryTelemetryContext();
		const { service, harness, faux, directory } = await setup([], 100_000, { entries: new Map(), valid: new Map() }, telemetry);
		const file = join(directory, "telemetry-tool-output.txt");
		await writeFile(file, "tool output visible in the managed trace", "utf8");
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("read", { path: file }), { stopReason: "toolUse" }),
			fauxAssistantMessage("The delegated answer with useful details."),
		]);

		const spawned = await service.spawn("telemetry-worker", undefined, "Read the file and summarize it.");
		await harness.waitForTask(spawned.reporterTaskId, BACKGROUND_CONTEXT);

		const spans = telemetry.getSpans();
		const requestSpan = spans.find((span) => span.name === "durable_subagents.request");
		const executionSpan = spans.find((span) => span.name === "durable_subagents.execution");
		expect(requestSpan?.attributes["managed_agent.task.text"]).toBe("Read the file and summarize it.");
		expect(executionSpan).toBeDefined();
		expect(executionSpan?.context["pi-memory-trace"]).toBe(requestSpan?.context["pi-memory-trace"]);
		expect(executionSpan?.events).toEqual(expect.arrayContaining([
			expect.objectContaining({ name: "managed_agent.user_message" }),
			expect.objectContaining({ name: "managed_agent.tool_call" }),
			expect.objectContaining({ name: "managed_agent.tool_result" }),
			expect.objectContaining({ name: "managed_agent.assistant_response" }),
			expect.objectContaining({ name: "managed_agent.report_created" }),
		]));
		const toolCall = executionSpan?.events.find((event) => event.name === "managed_agent.tool_call");
		const toolResult = executionSpan?.events.find((event) => event.name === "managed_agent.tool_result");
		expect(JSON.parse(String(toolCall?.attributes["tool.arguments"]))).toEqual({ path: file });
		expect(toolResult?.attributes["tool.output"]).toContain("tool output visible in the managed trace");
		const traces = spans.filter((span) => span.context["pi-memory-trace"] === requestSpan?.context["pi-memory-trace"]);
		expect(traces.some((span) => span.name === "pi.durable.phase")).toBe(true);
		const childSubmission = spans.find((span) => span.name === "pi.durable.submit");
		expect(childSubmission?.links.some((link) =>
			link.context["pi-memory-trace"] === executionSpan?.context["pi-memory-trace"],
		)).toBe(true);

		faux.setResponses([fauxAssistantMessage("The later request's answer.")]);
		const sent = await service.send("telemetry-worker", "Handle only this later request.");
		await harness.waitForTask(sent.reporterTaskId, BACKGROUND_CONTEXT);

		const sendExecution = telemetry.getSpans().find((span) =>
			span.name === "durable_subagents.execution"
			&& span.attributes["managed_agent.task.text"] === "Handle only this later request.",
		);

		const sendEvents = sendExecution?.events ?? [];
		expect(sendEvents.map((event) => event.name)).toEqual([
			"managed_agent.user_message",
			"managed_agent.assistant_response",
			"managed_agent.report_created",
		]);
		expect(JSON.stringify(sendEvents)).not.toContain("Read the file and summarize it.");
		expect(JSON.stringify(sendEvents)).not.toContain("telemetry-tool-output.txt");
		expect(JSON.stringify(sendEvents)).not.toContain("tool output visible in the managed trace");
	});

	it("assigns shared-run telemetry to each steered input segment once", async () => {
		const telemetry = new InMemoryTelemetryContext();
		const { service, harness, faux } = await setup([], 100_000, { entries: new Map(), valid: new Map() }, telemetry);
		faux.setResponses([
			fauxAssistantMessage(
				fauxToolCall("bash", { command: "sleep 1; printf 'shared-run-tool-output'" }),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("The shared run answer."),
		]);

		const first = await service.spawn("steering-worker", undefined, "Start the first request.");
		const child = await harness.conversation(first.conversationId, BACKGROUND_CONTEXT);

		if (child === undefined) {throw new Error("Expected the managed child conversation.");}

		const deadline = Date.now() + 5000;
		let toolCallVisible = false;

		while (Date.now() < deadline) {
			const view = await child.context(BACKGROUND_CONTEXT);
			toolCallVisible = view.entries.some((entry) =>
				AssistantEntry.is(entry)
				&& entry.model?.some((message) =>
					message.role === "assistant"
					&& message.content.some((part) => part.type === "toolCall" && part.name === "bash"),
				),
			);

			if (toolCallVisible) {break;}

			await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
		}

		expect(toolCallVisible).toBe(true);

		const second = await service.send("steering-worker", "Steer while the first request is running.");
		await Promise.all([
			harness.waitForTask(first.reporterTaskId, BACKGROUND_CONTEXT),
			harness.waitForTask(second.reporterTaskId, BACKGROUND_CONTEXT),
		]);

		const executions = telemetry.getSpans().filter((span) => span.name === "durable_subagents.execution");
		const firstExecution = executions.find((span) => span.attributes["managed_agent.task.text"] === "Start the first request.");
		const secondExecution = executions.find((span) => span.attributes["managed_agent.task.text"] === "Steer while the first request is running.");
		const firstEvents = firstExecution?.events ?? [];
		const secondEvents = secondExecution?.events ?? [];

		// Durable may settle both steered inputs with one answer. Transcript events before the later input
		// belong to the first trace; the later input and its resulting answer belong to the second trace.
		expect(faux.state.callCount).toBe(2);
		expect(firstEvents.map((event) => event.name)).toEqual([
			"managed_agent.user_message",
			"managed_agent.tool_call",
			"managed_agent.tool_result",
			"managed_agent.report_created",
		]);
		expect(secondEvents.map((event) => event.name)).toEqual([
			"managed_agent.user_message",
			"managed_agent.assistant_response",
			"managed_agent.report_created",
		]);
		expect(JSON.stringify(firstEvents)).not.toContain("Steer while the first request is running.");
		expect(JSON.stringify(secondEvents)).not.toContain("Start the first request.");
		expect(JSON.stringify(secondEvents)).not.toContain("shared-run-tool-output");
	});

	it("spawns, reuses, counts, reports, and retains a named child conversation", async () => {
		const { service, harness, root } = await setup(["first answer", "second answer"]);

		const spawned = await service.spawn("researcher", undefined, "Find one useful fact.");
		await harness.waitForTask(spawned.reporterTaskId, BACKGROUND_CONTEXT);
		const first = await service.status("researcher");
		expect(first.active).toBe(false);
		expect(first.incomingCount).toBe(1);
		expect(first.outgoingCount).toBe(0);
		await expect(harness.snapshot(SubagentsDoc, root.id, BACKGROUND_CONTEXT))
			.resolves.toMatchObject({ agents: { researcher: { latestTask: "Find one useful fact.", fresh: true } } });
		const herdrTarget = { tabId: "w1:t2", paneId: "w1:p2" };
		await service.setHerdrTarget("researcher", herdrTarget);
		expect(await service.herdrTarget("researcher")).toEqual(herdrTarget);
		expect(await service.herdrOutputVersion("researcher")).toBeUndefined();
		await service.setHerdrOutputVersion("researcher", 1);
		expect(await service.herdrOutputVersion("researcher")).toBe(1);
		expect(await service.herdrAgents()).toEqual([{ name: "researcher", conversationId: spawned.conversationId }]);

		const sent = await service.send("researcher", "Add one more detail.");
		expect(sent.conversationId).toBe(spawned.conversationId);
		await harness.waitForTask(sent.reporterTaskId, BACKGROUND_CONTEXT);
		const reports = await service.pendingReports();
		expect(reports).toHaveLength(2);

		for (const report of reports) {await service.markReportDelivered(report.id);}

		for (const report of reports) {await service.markReportDelivered(report.id);}

		const reused = await service.status("researcher");
		expect(reused.conversationId).toBe(spawned.conversationId);
		expect(reused.incomingCount).toBe(2);
		expect(reused.outgoingCount).toBe(2);
		await expect(harness.snapshot(SubagentsDoc, root.id, BACKGROUND_CONTEXT))
			.resolves.toMatchObject({ agents: { researcher: { latestTask: "Add one more detail.", fresh: false } } });
		await service.stop("researcher");
		await expect(service.status("researcher")).resolves.toMatchObject({
			conversationId: spawned.conversationId,
			active: false,
		});
	});

	it("provides live footer data with cumulative assistant turns and executed tool uses", async () => {
		const { service, harness, faux, directory, model } = await setup([], 100);
		const file = join(directory, "footer-input.txt");
		await writeFile(file, "The footer test file.", "utf8");
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("read", { path: file }), { stopReason: "toolUse" }),
			fauxAssistantMessage("The first request is complete."),
			fauxAssistantMessage("still working ".repeat(100)),
		]);

		const spawned = await service.spawn("footer-worker", undefined, "Read the footer test file.");
		await harness.waitForTask(spawned.reporterTaskId, BACKGROUND_CONTEXT);
		const sent = await service.send("footer-worker", "Check one more detail.");
		const deadline = Date.now() + 5000;
		let summary;

		while (Date.now() < deadline) {
			const summaries = await service.footerSummaries();
			summary = summaries.find(({ name }) => name === "footer-worker");

			if (faux.state.callCount >= 3 && summary?.turns === 2 && summary.toolUses === 1) {break;}

			await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
		}

		expect(summary).toMatchObject({
			name: "footer-worker",
			active: true,
			modelLabel: model.id,
			thinkingLevel: "off",
			turns: 2,
			toolUses: 1,
			incomingCount: 2,
			latestTask: "Check one more detail.",
			fresh: false,
		});
		expect(summary?.contextTokens).toEqual(expect.any(Number));
		expect(summary?.contextWindow).toBeGreaterThan(0);
		await service.stop("footer-worker");
		await harness.waitForTask(sent.reporterTaskId, BACKGROUND_CONTEXT);
		await expect(service.footerSummaries()).resolves.toEqual([]);
		await expect(service.footerSummaries(true)).resolves.toMatchObject([
			{ name: "footer-worker", active: false, latestTask: "Check one more detail.", turns: 2, toolUses: 1 },
		]);
	}, 10_000);

	it("makes concurrent ordinary spawn names unique against idle registered agents", async () => {
		const { service, harness } = await setup(["one", "two", "three"]);

		const [first, second] = await Promise.all([
			service.spawn("worker", undefined, "First task."),
			service.spawn("worker", undefined, "Second task."),
		]);

		await Promise.all([
			harness.waitForTask(first.reporterTaskId, BACKGROUND_CONTEXT),
			harness.waitForTask(second.reporterTaskId, BACKGROUND_CONTEXT),
		]);

		expect(new Set([first.name, second.name])).toEqual(new Set(["worker", "worker-2"]));
		const third = await service.spawn("worker", undefined, "Third task.");
		await harness.waitForTask(third.reporterTaskId, BACKGROUND_CONTEXT);
		expect(third.name).toBe("worker-3");
		expect((await service.list()).map((agent) => agent.name)).toEqual(["worker", "worker-2", "worker-3"]);
	});

	it("supports workflow-private agents without presets while preserving explicit preset configuration", async () => {
		const skillRoot = await mkdtemp(join(tmpdir(), "workflow-private-skill-"));
		directories.push(skillRoot);
		const skillDirectory = join(skillRoot, "preset-only-skill");
		await mkdir(skillDirectory, { recursive: true });
		await writeFile(join(skillDirectory, "SKILL.md"), "---\nname: preset-only-skill\ndescription: Preset-only instructions.\n---\n\nDo not appear in a no-preset agent.\n", "utf8");
		const skills = loadSkillsFromDir({ dir: skillRoot, source: "path" }).skills;

		const preset: AgentPreset = {
			id: "workflow-options-preset",
			description: "Verify explicit workflow preset configuration.",
			instructions: "Use this named preset.",
			model: { provider: "faux", modelId: "faux-pinned" },
			thinking: "low",
			tools: ["read"],
			skills: ["preset-only-skill"],
		};

		const presets: PresetCatalog = { entries: new Map([[preset.id, { preset }]]), valid: new Map([[preset.id, preset]]) };

		const { service, harness, root, directory, model } = await setup([
			"No-options report.",
			"Empty-options report.",
			"Label-only report.",
			"Preset-backed report.",
		], 100_000, presets, undefined, undefined, undefined, skills);

		const inheritedModel = { provider: model.provider, modelId: "faux-new-parent" };
		await service.updateInherited(inheritedModel, "high");

		const projectDirectory = join(directory, "workflow-project");
		const agentDirectory = join(directory, "workflow-agent");
		const workflowDirectory = join(projectDirectory, ".agents", "workflows");
		await mkdir(workflowDirectory, { recursive: true });
		await mkdir(agentDirectory, { recursive: true });
		await writeFile(join(workflowDirectory, "optional-preset.js"), [
			"export default defineWorkflow({",
			"  name: 'optional-preset', description: 'Exercise optional private-agent options.',",
			"  async run(_input, ctx) {",
			"    return [",
			"      await ctx.agent('No options.'),",
			"      await ctx.agent('Empty options.', {}),",
			"      await ctx.agent('Label only.', { label: 'inspection' }),",
			"      await ctx.agent('Preset-backed.', { presetId: 'workflow-options-preset', label: 'configured' }),",
			"    ];",
			"  },",
			"});",
		].join("\n"), "utf8");
		await writeFile(join(agentDirectory, "project-workflow-trust.json"), JSON.stringify({
			version: 1,
			projects: { [projectDirectory]: "trusted" },
		}), "utf8");

		const outcome = await runAvailableWorkflow({
			cwd: projectDirectory,
			agentDirectory,
			globalWorkflowDirectory: join(agentDirectory, "workflows"),
			host: { backend: createDurableWorkflowBackend(service) },
			workflowName: "optional-preset",
		});

		expect(outcome.result).toEqual([
			"No-options report.",
			"Empty-options report.",
			"Label-only report.",
			"Preset-backed report.",
		]);

		const privateConversationIds = (await harness.snapshot(SubagentsDoc, root.id, BACKGROUND_CONTEXT))?.workflowPrivateConversations ?? [];

		expect(privateConversationIds).toHaveLength(4);

		const privateConversations = await Promise.all(privateConversationIds.map(async (conversationId) => ({
			conversation: await harness.conversation(conversationId, BACKGROUND_CONTEXT),
			config: await harness.snapshot(AgentDoc, conversationId, BACKGROUND_CONTEXT),
		})));

		const noPresetConversations = privateConversations.slice(0, 3);

		for (const { conversation, config } of noPresetConversations) {
			const agent = await conversation?.agent(BACKGROUND_CONTEXT);
			expect(config).toMatchObject({ model: inheritedModel, thinkingLevel: "high" });
			expect(config?.tools).toBeUndefined();
			expect(config?.modelTools).toBeUndefined();
			expect(config?.instructions).not.toContain(preset.instructions);
			expect(config?.instructions).not.toContain("Do not appear in a no-preset agent.");
			expect(agent?.extensions.map((extension) => extension.name)).toEqual(["coding-tools", "managed-agent-execution-policy"]);
			expect(agent?.tools.map((tool) => tool.name)).toEqual(["read", "write", "edit", "bash"]);
		}

		const presetConversation = privateConversations[3];
		const presetAgent = await presetConversation?.conversation?.agent(BACKGROUND_CONTEXT);
		expect(presetConversation?.config).toMatchObject({
			model: preset.model,
			thinkingLevel: preset.thinking,
			tools: ["read"],
			modelTools: ["read"],
		});
		expect(presetConversation?.config?.instructions).toContain(preset.instructions);
		expect(presetConversation?.config?.instructions).toContain("Do not appear in a no-preset agent.");
		expect(presetAgent?.tools.map((tool) => tool.name)).toEqual(["read"]);
	});

	it("keeps a workflow subagent private when its label matches an ordinary managed-agent name", async () => {
		const preset: AgentPreset = {
			id: "workflow-isolation",
			description: "Preset for private workflow requests.",
			instructions: "Return a brief useful report.",
			thinking: "off",
		};

		const presets: PresetCatalog = {
			entries: new Map([[preset.id, { preset }]]),
			valid: new Map([[preset.id, preset]]),
		};

		const { service, harness, directory } = await setup([
			"Initial ordinary report.",
			"Private workflow report.",
			"Ordinary follow-up report.",
		], 100_000, presets);

		const ordinary = await service.spawn("workflow-label", preset.id, "Initial ordinary task.");
		await harness.waitForTask(ordinary.reporterTaskId, BACKGROUND_CONTEXT);
		const projectDirectory = join(directory, "project");
		const agentDirectory = join(directory, "pi-agent");
		const workflowDirectory = join(projectDirectory, ".agents", "workflows");
		await mkdir(workflowDirectory, { recursive: true });
		await mkdir(agentDirectory, { recursive: true });

		const source = [
			"export default defineWorkflow({",
			"  name: 'isolation', description: 'Use an ordinary name as a descriptive label.',",
			"  run(_input, ctx) { return ctx.agent('Private workflow task.', { presetId: 'workflow-isolation', label: 'workflow-label' }); },",
			"});",
		].join("\n");

		await writeFile(join(workflowDirectory, "isolation.js"), source, "utf8");
		await writeFile(join(agentDirectory, "project-workflow-trust.json"), JSON.stringify({
			version: 1,
			projects: { [projectDirectory]: "trusted" },
		}), "utf8");

		const host = { backend: createDurableWorkflowBackend(service) };

		const workflowOutcome = await runAvailableWorkflow({ cwd: projectDirectory, agentDirectory, globalWorkflowDirectory: join(agentDirectory, "workflows"), host, workflowName: "isolation" });
		expect(workflowOutcome.result).toBe("Private workflow report.");
		expect((await service.list()).map(({ name }) => name)).toEqual(["workflow-label"]);
		expect(await service.status("workflow-label")).toMatchObject({ incomingCount: 1, outgoingCount: 0 });

		const followUp = await service.send("workflow-label", "Ordinary follow-up task.");
		await expect(service.waitForReport(followUp)).resolves.toMatchObject({ text: "Ordinary follow-up report." });
		expect(await service.status("workflow-label")).toMatchObject({ incomingCount: 2 });
	});

	it("defaults missing persisted message counters to zero", async () => {
		const { service, harness, root } = await setup(["legacy answer"]);
		const spawned = await service.spawn("legacy-agent", undefined, "Create existing state.");
		await harness.waitForTask(spawned.reporterTaskId, BACKGROUND_CONTEXT);
		await root.commit(async (tx) => {
			const state = await tx.doc(SubagentsDoc, root.id);
			const record = state.agents["legacy-agent"];

			if (record === undefined) {
				throw new Error("Legacy managed-agent state missing.");
			}

			record.incomingCount = 0;
			record.outgoingCount = 0;

		}, BACKGROUND_CONTEXT);

		expect(await service.status("legacy-agent")).toMatchObject({ incomingCount: 0, outgoingCount: 0 });
	});

	it("uses a matching preset name when presetId is empty", async () => {
		const preset: AgentPreset = {
			id: "named-preset",
			description: "A preset selected by the agent name.",
			instructions: "Use the named preset configuration.",
			model: { provider: "faux", modelId: "faux-pinned" },
			thinking: "low",
			tools: ["read"],
		};

		const presets: PresetCatalog = {
			entries: new Map([[preset.id, { preset }]]),
			valid: new Map([[preset.id, preset]]),
		};

		const { service, harness } = await setup(["Done."], 100_000, presets);

		const spawned = await service.spawn(preset.id, "", "Use the preset matching this name.");
		await harness.waitForTask(spawned.reporterTaskId, BACKGROUND_CONTEXT);
		const child = await harness.conversation(spawned.conversationId, BACKGROUND_CONTEXT);
		const agent = await child?.agent(BACKGROUND_CONTEXT);
		const config = await harness.snapshot(AgentDoc, spawned.conversationId, BACKGROUND_CONTEXT);

		expect(await service.list()).toMatchObject([{ name: preset.id, presetId: preset.id }]);
		expect(config).toMatchObject({
			model: preset.model,
			thinkingLevel: preset.thinking,
			tools: ["read"],
			modelTools: ["read"],
		});
		expect(config?.instructions).toContain(preset.instructions);
		expect(agent?.tools.map((tool) => tool.name)).toEqual(["read"]);
	});

	it("keeps an explicit empty preset allowlist empty in the resolved agent configuration", async () => {
		const preset: AgentPreset = {
			id: "no-tools",
			description: "Has no executable tools.",
			instructions: "Respond without tools.",
			tools: [],
		};

		const presets: PresetCatalog = { entries: new Map([[preset.id, { preset }]]), valid: new Map([[preset.id, preset]]) };
		const { service, harness } = await setup(["Done."], 100_000, presets);
		const spawned = await service.spawn(preset.id, undefined, "Finish without tools.");
		await harness.waitForTask(spawned.reporterTaskId, BACKGROUND_CONTEXT);
		const child = await harness.conversation(spawned.conversationId, BACKGROUND_CONTEXT);
		const agent = await child?.agent(BACKGROUND_CONTEXT);
		const config = await harness.snapshot(AgentDoc, spawned.conversationId, BACKGROUND_CONTEXT);

		expect(config?.tools).toEqual([]);
		expect(config?.modelTools).toEqual([]);
		expect(agent?.extensions).toEqual([]);
		expect(agent?.tools).toEqual([]);
	});

	it("uses generic configuration when an empty presetId has no matching name", async () => {
		const sandbox = new CodemodeSandbox();
		codemodeSandboxes.push(sandbox);
		const codemodeExtension = createCodemodeExtension({ sandbox, models: false });

		const preset: AgentPreset = {
			id: "scout",
			description: "A separate Code Mode preset.",
			instructions: "Use Code Mode.",
			codemode: true,
		};

		const presets: PresetCatalog = {
			entries: new Map([[preset.id, { preset }]]),
			valid: new Map([[preset.id, preset]]),
		};

		const { service, harness, parentModel } = await setup(["Done."], 100_000, presets, undefined, codemodeExtension);

		const spawned = await service.spawn("unconfigured", "", "Use the generic configuration.");
		await harness.waitForTask(spawned.reporterTaskId, BACKGROUND_CONTEXT);
		const child = await harness.conversation(spawned.conversationId, BACKGROUND_CONTEXT);
		const agent = await child?.agent(BACKGROUND_CONTEXT);
		const config = await harness.snapshot(AgentDoc, spawned.conversationId, BACKGROUND_CONTEXT);

		expect(await service.list()).toMatchObject([{ name: "unconfigured", presetId: null }]);
		expect(config).toMatchObject({ model: parentModel, thinkingLevel: "off" });
		expect(config?.tools).toBeUndefined();
		expect(config?.modelTools).toBeUndefined();
		expect(agent?.extensions.map((extension) => extension.name)).toEqual(["coding-tools", "managed-agent-execution-policy"]);
		expect(agent?.tools.map((tool) => tool.name)).toEqual(["read", "write", "edit", "bash"]);
	});

	it("rejects missing and invalid explicitly requested presets before creating any managed agent", async () => {
		const presets: PresetCatalog = {
			entries: new Map([["broken", { error: "Invalid fixture definition." }]]),
			valid: new Map(),
		};

		const { service } = await setup([], 100_000, presets);

		await expect(service.spawn("missing-worker", "missing", "Try a missing preset.")).rejects.toThrow(/Preset "missing" was not found/);
		await expect(service.spawn("broken-worker", "broken", "Try an invalid preset.")).rejects.toThrow(/Preset "broken" is invalid: Invalid fixture definition/);
		await expect(service.list()).resolves.toEqual([]);
	});

	it("rejects an unavailable explicit model before creating any managed agent", async () => {
		const preset: AgentPreset = {
			id: "unavailable",
			description: "An unavailable model.",
			instructions: "Invalid model must fail before creation.",
			model: { provider: "faux", modelId: "not-installed" },
		};

		const presets: PresetCatalog = {
			entries: new Map([[preset.id, { preset }]]),
			valid: new Map([[preset.id, preset]]),
		};

		const { service } = await setup([], 100_000, presets);

		await expect(service.spawn("unavailable", undefined, "Try this preset.")).rejects.toThrow(/not present in Pi's model registry/);
		await expect(service.list()).resolves.toEqual([]);
	});

	it("rejects an explicit model without configured provider authentication", async () => {
		const preset: AgentPreset = {
			id: "no-login",
			description: "A model that needs authentication.",
			instructions: "Never fall back to another provider.",
			model: { provider: "faux", modelId: "faux-pinned" },
		};

		const presets: PresetCatalog = {
			entries: new Map([[preset.id, { preset }]]),
			valid: new Map([[preset.id, preset]]),
		};

		const { service, modelRegistry } = await setup([], 100_000, presets);
		vi.spyOn(modelRegistry, "hasConfiguredAuth").mockReturnValue(false);

		await expect(service.spawn("no-login", undefined, "Try this preset.")).rejects.toThrow(/unavailable with Pi's configured provider authentication/);
		await expect(service.list()).resolves.toEqual([]);
	});

	it("surfaces preset authentication failures before private workflow request acceptance", async () => {
		const preset: AgentPreset = {
			id: "private-auth",
			description: "Private workflow preset with unavailable authentication.",
			instructions: "Return a brief useful report.",
			model: { provider: "faux", modelId: "faux-pinned" },
		};

		const presets: PresetCatalog = {
			entries: new Map([[preset.id, { preset }]]),
			valid: new Map([[preset.id, preset]]),
		};

		const { service, harness, root, modelRegistry, directory } = await setup([], 100_000, presets);
		vi.spyOn(modelRegistry, "hasConfiguredAuth").mockReturnValue(false);
		const projectDirectory = join(directory, "private-workflow-project");
		const agentDirectory = join(directory, "pi-agent");
		const workflowDirectory = join(projectDirectory, ".agents", "workflows");
		await mkdir(workflowDirectory, { recursive: true });
		await mkdir(agentDirectory, { recursive: true });

		const source = [
			"export default defineWorkflow({",
			"  name: 'private-auth-check', description: 'Surface preset setup errors.',",
			"  run(_input, ctx) { return ctx.agent('Check private preset auth.', { presetId: 'private-auth', label: 'auth check' }); },",
			"});",
		].join("\n");

		await writeFile(join(workflowDirectory, "private-auth.js"), source, "utf8");
		await writeFile(join(agentDirectory, "project-workflow-trust.json"), JSON.stringify({
			version: 1,
			projects: { [projectDirectory]: "trusted" },
		}), "utf8");

		const host = { backend: createDurableWorkflowBackend(service) };

		await expect(runAvailableWorkflow({
			cwd: projectDirectory,
			agentDirectory,
			globalWorkflowDirectory: join(agentDirectory, "workflows"),
			host,
			workflowName: "private-auth-check",
		})).rejects.toMatchObject({
			code: "workflow_backend_start_failure",
			cause: { code: "workflow_agent_spawn_failure" },
			message: expect.stringContaining("unavailable with Pi's configured provider authentication"),
		});
		expect(await service.list()).toEqual([]);
		await expect(harness.snapshot(SubagentsDoc, root.id, BACKGROUND_CONTEXT)).resolves.toMatchObject({ agents: {} });
	});

	it("enables Code Mode while restricting its callable tools to a preset allowlist", async () => {
		const sandbox = new CodemodeSandbox();
		codemodeSandboxes.push(sandbox);
		const codemodeExtension = createCodemodeExtension({ sandbox, models: false });

		const preset: AgentPreset = {
			id: "scout",
			description: "Explore read-only.",
			instructions: "Do not edit files.",
			tools: ["read", "bash"],
			thinking: "low",
			codemode: true,
		};

		const presets: PresetCatalog = {
			entries: new Map([[preset.id, { preset }]]),
			valid: new Map([[preset.id, preset]]),
		};

		const { service, harness } = await setup([], 100_000, presets, undefined, codemodeExtension);
		const spawned = await service.spawn("scout", undefined, "Inspect the project.");
		const child = await harness.conversation(spawned.conversationId, BACKGROUND_CONTEXT);
		const agent = await child?.agent(BACKGROUND_CONTEXT);

		expect(codemodeExtension.tools?.map((tool) => tool.name)).toEqual(["codemode"]);
		expect(agent?.extensions.map((extension) => extension.name)).toEqual(["coding-tools", "codemode", "managed-agent-execution-policy"]);
		expect(agent?.tools.map((tool) => tool.name)).toEqual(["read", "bash", "codemode"]);
		expect(agent?.callable.map((tool) => tool.name)).toEqual(["read", "bash"]);
		const config = await harness.snapshot(AgentDoc, spawned.conversationId, BACKGROUND_CONTEXT);
		expect(config?.tools).toEqual(["read", "bash", "codemode"]);
		expect(config?.modelTools).toEqual(config?.tools);
		expect(agent?.thinkingLevel).toBe("low");
	});

	it("rejects a selectable codemode tool when Code Mode is also enabled", async () => {
		const sandbox = new CodemodeSandbox();
		codemodeSandboxes.push(sandbox);
		const codemodeExtension = createCodemodeExtension({ sandbox, models: false });
		const customExtension = fixtureToolExtension("custom-codemode-tools", "codemode");

		const preset: AgentPreset = {
			id: "ambiguous-codemode",
			description: "Has a name collision with Code Mode.",
			instructions: "Never start with ambiguous tools.",
			tools: ["codemode"],
			codemode: true,
		};

		const presets: PresetCatalog = { entries: new Map([[preset.id, { preset }]]), valid: new Map([[preset.id, preset]]) };
		const { service } = await setup([], 100_000, presets, undefined, codemodeExtension, customExtension);

		await expect(service.spawn(preset.id, undefined, "Try the ambiguous selection."))
			.rejects.toThrow(/Tool name collision for "codemode".*custom-codemode-tools.*codemode/);
		expect(await service.list()).toEqual([]);
	});

	it("allows a selectable custom codemode tool when Code Mode is not enabled", async () => {
		const customExtension = fixtureToolExtension("custom-codemode-tools", "codemode");

		const preset: AgentPreset = {
			id: "custom-codemode",
			description: "Uses a provider's custom codemode tool.",
			instructions: "Use the provider tool.",
			tools: ["codemode"],
		};

		const presets: PresetCatalog = { entries: new Map([[preset.id, { preset }]]), valid: new Map([[preset.id, preset]]) };
		const { service, harness } = await setup(["Done."], 100_000, presets, undefined, undefined, customExtension);
		const spawned = await service.spawn(preset.id, undefined, "Use the custom tool if needed.");
		await harness.waitForTask(spawned.reporterTaskId, BACKGROUND_CONTEXT);
		const child = await harness.conversation(spawned.conversationId, BACKGROUND_CONTEXT);
		const agent = await child?.agent(BACKGROUND_CONTEXT);
		const config = await harness.snapshot(AgentDoc, spawned.conversationId, BACKGROUND_CONTEXT);

		expect(agent?.extensions.map((extension) => extension.name)).toEqual(["custom-codemode-tools"]);
		expect(agent?.tools.map((tool) => tool.name)).toEqual(["codemode"]);
		expect(config?.tools).toEqual(["codemode"]);
		expect(config?.modelTools).toEqual(config?.tools);
	});

	it("allowlists public tools and injects exact Pi skill instructions for named and workflow-private agents", async () => {
		const directory = await mkdtemp(join(tmpdir(), "durable-subagent-skill-fixture-"));
		directories.push(directory);
		const skillDirectory = join(directory, "custom-search-skill");
		await mkdir(skillDirectory, { recursive: true });
		await writeFile(join(skillDirectory, "SKILL.md"), String.raw`---
name: custom-search-skill
description: Search carefully.
---

Keep the exact source URL and qualify unsupported findings.
`, "utf8");
		const skills = loadSkillsFromDir({ dir: directory, source: "path" }).skills;
		const publicTools = createDurableToolsExtension({ tavilyApiKey: "fixture-key" });

		const preset: AgentPreset = {
			id: "researcher",
			description: "Search using public tools.",
			instructions: "Research carefully.",
			tools: ["web_search"],
			skills: ["custom-search-skill"],
		};

		const presets: PresetCatalog = { entries: new Map([[preset.id, { preset }]]), valid: new Map([[preset.id, preset]]) };
		const { service, harness, root } = await setup(["Named research done.", "Private research done."], 100_000, presets, undefined, undefined, publicTools, skills);

		const spawned = await service.spawn("named-researcher", preset.id, "Research the named task.");
		await harness.waitForTask(spawned.reporterTaskId, BACKGROUND_CONTEXT);
		const namedConversation = await harness.conversation(spawned.conversationId, BACKGROUND_CONTEXT);
		const namedAgent = await namedConversation?.agent(BACKGROUND_CONTEXT);
		const namedConfig = await harness.snapshot(AgentDoc, spawned.conversationId, BACKGROUND_CONTEXT);

		const privateRequest = await service.spawnPrivate(preset.id, "Research the private task.");
		await harness.waitForTask(privateRequest.reporterTaskId, BACKGROUND_CONTEXT);
		const privateConversation = await harness.conversation(privateRequest.conversationId, BACKGROUND_CONTEXT);
		const privateAgent = await privateConversation?.agent(BACKGROUND_CONTEXT);
		const privateConfig = await harness.snapshot(AgentDoc, privateRequest.conversationId, BACKGROUND_CONTEXT);

		const rootAgent = await root.agent(BACKGROUND_CONTEXT);
		expect(rootAgent.extensions.map((extension) => extension.name)).toEqual(["coding-tools"]);
		expect(rootAgent.tools.map((tool) => tool.name)).not.toContain("web_search");
		expect(namedAgent?.tools.map((tool) => tool.name)).toEqual(["web_search"]);
		expect(namedConfig?.tools).toEqual(["web_search"]);
		expect(namedConfig?.modelTools).toEqual(namedConfig?.tools);
		expect(namedAgent?.extensions.map((extension) => extension.name)).toEqual(["durable-public-tools"]);
		expect(namedConfig?.instructions).toContain("Keep the exact source URL and qualify unsupported findings.");
		expect(namedConfig?.instructions).toContain(skills[0]?.baseDir);
		expect(privateAgent?.tools.map((tool) => tool.name)).toEqual(["web_search"]);
		expect(privateConfig?.tools).toEqual(["web_search"]);
		expect(privateConfig?.modelTools).toEqual(privateConfig?.tools);
		expect(privateAgent?.extensions.map((extension) => extension.name)).toEqual(["durable-public-tools"]);
		expect(privateConfig?.instructions).toContain("Keep the exact source URL and qualify unsupported findings.");
		expect(privateConfig?.instructions).toContain(skills[0]?.baseDir);
	});

	it("fails unavailable tool and skill selections before managed-agent creation", async () => {
		const unavailableTool: AgentPreset = { id: "missing-tool", description: "Missing tool.", instructions: "Never start.", tools: ["web_search"] };
		const unavailableSkill: AgentPreset = { id: "missing-skill", description: "Missing skill.", instructions: "Never start.", skills: ["not-installed"] };

		const presets: PresetCatalog = {
			entries: new Map([[unavailableTool.id, { preset: unavailableTool }], [unavailableSkill.id, { preset: unavailableSkill }]]),
			valid: new Map([[unavailableTool.id, unavailableTool], [unavailableSkill.id, unavailableSkill]]),
		};

		const { service } = await setup([], 100_000, presets);

		await expect(service.spawn(unavailableTool.id, undefined, "Try missing tool.")).rejects.toThrow(/web_search.*unavailable/);
		await expect(service.spawnPrivate(unavailableSkill.id, "Try missing skill.")).rejects.toThrow(/Pi skill "not-installed".*unavailable/);
		await expect(service.list()).resolves.toEqual([]);
	});

	it("collects completed response usage separately across agents and configured models", async () => {
		const pinnedPreset: AgentPreset = {
			id: "pinned-usage",
			description: "Uses a separate model for usage accounting.",
			instructions: "Finish the task.",
			model: { provider: "faux", modelId: "faux-pinned" },
		};

		const presets: PresetCatalog = {
			entries: new Map([[pinnedPreset.id, { preset: pinnedPreset }]]),
			valid: new Map([[pinnedPreset.id, pinnedPreset]]),
		};

		const { service, harness } = await setup(["Inherited model completed.", "Pinned model completed."], 100_000, presets);
		const inherited = await service.spawn("inherited-usage", undefined, "Use the inherited model.");
		const pinned = await service.spawn("pinned-usage-agent", pinnedPreset.id, "Use the pinned model.");
		await Promise.all([
			harness.waitForTask(inherited.reporterTaskId, BACKGROUND_CONTEXT),
			harness.waitForTask(pinned.reporterTaskId, BACKGROUND_CONTEXT),
		]);

		const records = await service.completedModelUsage();

		expect(records).toEqual(expect.arrayContaining([
			expect.objectContaining({ agentName: "inherited-usage", provider: "faux", model: "faux-parent", usage: expect.objectContaining({ totalTokens: expect.any(Number) }) }),
			expect.objectContaining({ agentName: "pinned-usage-agent", provider: "faux", model: "faux-pinned", usage: expect.objectContaining({ totalTokens: expect.any(Number) }) }),
		]));
		expect(new Set(records.map(({ sourceId }) => sourceId)).size).toBe(records.length);
	});

	it("recovers ownership when the private creation commit succeeds but its acknowledgement is lost", async () => {
		const preset: AgentPreset = {
			id: "workflow-interrupted-usage",
			description: "Private preset for interruption recovery.",
			instructions: "Return a brief useful report.",
		};

		const presets: PresetCatalog = {
			entries: new Map([[preset.id, { preset }]]),
			valid: new Map([[preset.id, preset]]),
		};

		const { service, harness, root } = await setup(["Persisted after lost acknowledgement."], 100_000, presets);
		const originalCommit = root.commit.bind(root);
		let loseFirstAcknowledgement = true;
		const commitSpy = vi.spyOn(root, "commit");

		commitSpy.mockImplementation(async (...args) => {
			const result = await originalCommit(...args);

			if (loseFirstAcknowledgement) {
				loseFirstAcknowledgement = false;
				throw new Error("Injected process interruption after durable commit.");
			}

			return result;
		});

		try {
			await expect(service.spawnPrivate(preset.id, "Complete work despite the interrupted acknowledgement."))
				.rejects.toThrow("Injected process interruption after durable commit.");
			expect(commitSpy).toHaveBeenCalledOnce();
		} finally {
			commitSpy.mockRestore();
		}

		const state = await harness.snapshot(SubagentsDoc, root.id, BACKGROUND_CONTEXT);
		const privateConversationId = state?.workflowPrivateConversations?.[0];

		expect(privateConversationId).toBeDefined();
		await vi.waitFor(async () => {
			const records = await service.completedModelUsage();

			expect(records).toEqual(expect.arrayContaining([
				expect.objectContaining({ category: "workflow-private", provider: "faux" }),
			]));
		}, { timeout: 5000 });
		expect(await service.list()).toEqual([]);
	});

	it("accounts persisted responses from multiple private conversations without requiring reports", async () => {
		const preset: AgentPreset = {
			id: "workflow-usage",
			description: "Private preset for usage accounting.",
			instructions: "Return a brief useful report.",
		};

		const presets: PresetCatalog = {
			entries: new Map([[preset.id, { preset }]]),
			valid: new Map([[preset.id, preset]]),
		};

		const { service, harness, root } = await setup([
			"Named response.",
			"First private response.",
			"Second private response.",
		], 100_000, presets);

		const named = await service.spawn("named-usage", undefined, "Complete named work.");

		const privateRequests = await Promise.all([
			service.spawnPrivate(preset.id, "Complete private work one."),
			service.spawnPrivate(preset.id, "Complete private work two."),
		]);

		await Promise.all([
			harness.waitForTask(named.reporterTaskId, BACKGROUND_CONTEXT),
			...privateRequests.map((request) => harness.waitForTask(request.reporterTaskId, BACKGROUND_CONTEXT)),
		]);

		for (const [conversationId, input] of privateRequests.map((request, index) => [request.conversationId, index + 10] as const)) {
			const child = await harness.conversation(conversationId, BACKGROUND_CONTEXT);

			const responses = [
				{ ...fauxAssistantMessage(`Additional ${input} response.`), provider: "faux", model: "faux-parent", usage: usage(input, 0.02) },
				{ ...fauxAssistantMessage(`Different model response ${input}.`), provider: "other-provider", model: "private-model", usage: usage(input + 1, 0.03) },
			];

			await child!.commit(async (tx) => {
				for (const response of responses) {await tx.appendEntry(AssistantEntry, conversationId, { model: [response] });}
			}, BACKGROUND_CONTEXT);
		}

		// Simulate reporter failure after child responses have committed: usage must be recoverable without a report.
		await root.commit(async (tx) => {
			const state = await tx.doc(SubagentsDoc, root.id);

			for (const [reportId, report] of Object.entries(state.reports)) {
				if (report.requestOwner === "workflow") {delete state.reports[reportId];}
			}
		}, BACKGROUND_CONTEXT);

		const records = await service.completedModelUsage();
		const privateRecords = records.filter(({ category }) => category === "workflow-private");
		const stats = await service.stats();
		const privateRow = stats.rows.find(({ name }) => name === "Workflow-private");
		const persistedPrivateIds = (await harness.snapshot(SubagentsDoc, root.id, BACKGROUND_CONTEXT))?.workflowPrivateConversations;

		expect(privateRecords).toHaveLength(6);
		expect(new Set(records.map(({ sourceId }) => sourceId)).size).toBe(records.length);
		expect(privateRecords).toEqual(expect.arrayContaining([
			expect.objectContaining({ provider: "faux", model: "faux-parent" }),
			expect.objectContaining({ provider: "other-provider", model: "private-model" }),
		]));
		expect(privateRow?.usage).toMatchObject({
			input: privateRecords.reduce((total, record) => total + record.usage.input, 0),
			output: privateRecords.reduce((total, record) => total + record.usage.output, 0),
			cost: privateRecords.reduce((total, record) => total + record.usage.cost.total, 0),
		});
		expect(stats.total.input).toBe(records.reduce((total, record) => total + record.usage.input, 0));
		expect(persistedPrivateIds).toHaveLength(2);
		expect((await service.list()).map(({ name }) => name)).toEqual(["named-usage"]);
		await expect(service.status("workflow-private")).rejects.toThrow(/No managed agent/);
		const reports = (await harness.snapshot(SubagentsDoc, root.id, BACKGROUND_CONTEXT))?.reports ?? {};
		expect(Object.values(reports).filter(({ requestOwner }) => requestOwner === "workflow")).toEqual([]);
	});

	it("stats total only managed child usage and sort agents by descending cost", async () => {
		const { service, harness, root } = await setup(["first", "second"]);
		const first = await service.spawn("first-agent", undefined, "First task.");
		const second = await service.spawn("second-agent", undefined, "Second task.");
		await Promise.all([
			harness.waitForTask(first.reporterTaskId, BACKGROUND_CONTEXT),
			harness.waitForTask(second.reporterTaskId, BACKGROUND_CONTEXT),
		]);

		for (const [conversationId, input, cost] of [
			[first.conversationId, 10, 0.1],
			[second.conversationId, 20, 0.4],
		] as const) {
			const child = await harness.conversation(conversationId, BACKGROUND_CONTEXT);
			await child!.commit(async (tx) => {
				const state = await tx.doc(UsageDoc, conversationId);
				state.models["faux/faux-parent"] = usage(input, cost);
			}, BACKGROUND_CONTEXT);
		}

		await root.commit(async (tx) => {
			const state = await tx.doc(UsageDoc, root.id);
			state.models["faux/faux-parent"] = usage(999, 99);
		}, BACKGROUND_CONTEXT);

		const stats = await service.stats();
		expect(stats.total).toMatchObject({ input: 30, output: 4, totalTokens: 48, cost: 0.5 });
		expect(stats.rows.map(({ name }) => name)).toEqual(["second-agent", "first-agent"]);
	});

	it("stop-all cancels active managed work but retains idle registered agents", async () => {
		const { service } = await setup(["ignored one", "ignored two"]);
		await service.spawn("first-worker", undefined, "Work that will be stopped.");
		await service.spawn("second-worker", undefined, "More work that will be stopped.");

		const stopped = await service.stopAll();
		expect(stopped.sort()).toEqual(["first-worker", "second-worker"]);
		expect((await service.list()).map(({ name, active }) => ({ name, active }))).toEqual([
			{ name: "first-worker", active: false },
			{ name: "second-worker", active: false },
		]);
		expect(await service.pendingReports()).toEqual([]);
		expect((await service.herdrDisplayAgents()).every(({ active }) => !active)).toBe(true);
		expect((await service.status("first-worker")).outgoingCount).toBe(0);
	});

	it("tracks model and thinking inheritance while preserving explicit preset allowlists", async () => {
		const preset: AgentPreset = {
			id: "pinned",
			description: "A pinned agent configuration.",
			instructions: "Use the pinned configuration.",
			model: { provider: "faux", modelId: "faux-pinned" },
				thinking: "low",
				tools: ["read"],
		};



		const catalog: PresetCatalog = {
			entries: new Map([[preset.id, { preset }]]),
			valid: new Map([[preset.id, preset]]),
		};

		const { service, harness, model } = await setup(["inherited", "pinned", "generic"], 100_000, catalog);

		const inherited = await service.spawn("default", undefined, "Use the current parent settings.");
		const pinned = await service.spawn("pinned", undefined, "Use the configured preset.");
		const generic = await service.spawn("ad-hoc", undefined, "Use the generic tool set.");
		await Promise.all([
			harness.waitForTask(inherited.reporterTaskId, BACKGROUND_CONTEXT),
			harness.waitForTask(pinned.reporterTaskId, BACKGROUND_CONTEXT),
			harness.waitForTask(generic.reporterTaskId, BACKGROUND_CONTEXT),
		]);

		const newParent = { provider: model.provider, modelId: "faux-pinned" };
		await service.updateInherited(newParent, "high");
		const inheritedConfig = await harness.snapshot(AgentDoc, inherited.conversationId, BACKGROUND_CONTEXT);
		const pinnedConfig = await harness.snapshot(AgentDoc, pinned.conversationId, BACKGROUND_CONTEXT);
		const genericConfig = await harness.snapshot(AgentDoc, generic.conversationId, BACKGROUND_CONTEXT);

		expect(inheritedConfig).toMatchObject({ model: newParent, thinkingLevel: "high" });
		expect(pinnedConfig).toMatchObject({ model: { provider: "faux", modelId: "faux-pinned" }, thinkingLevel: "low", tools: ["read"], modelTools: ["read"] });
		expect(genericConfig).toMatchObject({ model: newParent, thinkingLevel: "high" });
		expect(genericConfig?.tools).toBeUndefined();
		expect(genericConfig?.modelTools).toBeUndefined();
		expect((await service.status("ad-hoc")).presetId).toBeNull();
	});

	it("reopens a child run and pending reporter from the same SQLite sidecar", async () => {
		const slowAnswer = "x".repeat(250);

		const pinnedPreset: AgentPreset = {
			id: "pinned-reopen",
			description: "Keep the explicitly selected settings when the root changes.",
			instructions: "Remain pinned after reopen.",
			model: { provider: "faux", modelId: "faux-pinned" },
			thinking: "low",
		};

		const presets: PresetCatalog = { entries: new Map([[pinnedPreset.id, { preset: pinnedPreset }]]), valid: new Map([[pinnedPreset.id, pinnedPreset]]) };
		const setupResult = await setup([slowAnswer], 1, presets);
		const { service, harness, faux, models, durableRegistry, cwd, directory, modelRegistry, parentModel, executionPolicy, managedAgentToolsExtension } = setupResult;
		const spawned = await service.spawn("resumable", undefined, "Keep working across restart.");
		const pinned = await service.spawn("pinned-agent", pinnedPreset.id, "Keep this agent pinned across restart.");
		await service.stop("pinned-agent");
		await harness.waitForTask(pinned.reporterTaskId, BACKGROUND_CONTEXT);

		for (const report of await service.pendingReports()) {
			if (report.agentName === "pinned-agent") {await service.markReportDelivered(report.id);}
		}

		const deadline = Date.now() + 3000;

		while (!(await service.status("resumable")).active && Date.now() < deadline) {
			await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
		}

		expect((await service.status("resumable")).active).toBe(true);
		await service.setHerdrPaneCreationPending(true);
		const displayBeforeRestart = (await service.herdrDisplayAgents()).find(({ name }) => name === "resumable")!;
		expect(displayBeforeRestart.workStart).toEqual(expect.any(Number));

		const openIndex = openHarnesses.indexOf(harness);

		if (openIndex >= 0) {openHarnesses.splice(openIndex, 1);}

		await harness.close(BACKGROUND_CONTEXT);
		faux.appendResponses([fauxAssistantMessage("Recovered after restart.")]);

		const refreshedParent = { provider: parentModel.provider, modelId: "faux-new-parent" };

		const reopened = await Harness.open(await openNodeSqliteStorage(join(directory, "session.sqlite")), {
			models,
			registry: durableRegistry,
			settings: { extensions: [CodingTools] },
			env: (target) => new NodeExecutionEnv({ cwd: target.cwd ?? cwd }),
		}, BACKGROUND_CONTEXT);

		openHarnesses.push(reopened);

		const root = await reopened.root(BACKGROUND_CONTEXT, {
			agent: { model: refreshedParent, thinkingLevel: "high", extensions: [CodingTools] },
		});

		const reopenedService = new AgentService({
			harness: reopened,
			root,
			cwd,
			presets: { entries: new Map(), valid: new Map() },
			modelRegistry,
			parentModel: refreshedParent,
			parentThinking: "high",
			toolRegistry: new ToolRegistry([CodingTools]),
			executionPolicy,
			managedAgentToolsExtension,
		});

		expect(await root.agent(BACKGROUND_CONTEXT)).toMatchObject({ model: parentModel, thinkingLevel: "off" });
		await reopenedService.initialize();
		expect(await root.agent(BACKGROUND_CONTEXT)).toMatchObject({ model: refreshedParent, thinkingLevel: "high" });
		expect(await reopened.snapshot(AgentDoc, spawned.conversationId, BACKGROUND_CONTEXT)).toMatchObject({ model: refreshedParent, thinkingLevel: "high" });
		expect(await reopened.snapshot(AgentDoc, pinned.conversationId, BACKGROUND_CONTEXT)).toMatchObject({
			model: { provider: "faux", modelId: "faux-pinned" }, thinkingLevel: "low",
		});
		expect(await reopenedService.herdrPaneCreationPending()).toBe(true);
		reopened.resume();
		await reopened.waitForTask(spawned.reporterTaskId, BACKGROUND_CONTEXT);

		expect(await reopenedService.status("resumable")).toMatchObject({
			conversationId: spawned.conversationId,
			incomingCount: 1,
		});
		expect((await reopenedService.herdrDisplayAgents()).find(({ name }) => name === "resumable"))
			.toEqual({ ...displayBeforeRestart, active: false });
		expect(await reopenedService.herdrPaneCreationPending()).toBe(true);
		await reopenedService.setHerdrPaneCreationPending(false);
		expect(await reopenedService.herdrPaneCreationPending()).toBe(false);
		const recoveredReports = await reopenedService.pendingReports();
		expect(recoveredReports).toEqual([
			expect.objectContaining({ agentName: "resumable", text: expect.any(String), delivered: false }),
		]);
	}, 20_000);
});
