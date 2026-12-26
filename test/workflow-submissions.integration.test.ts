import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, awaitWithContext } from "@earendil-works/chord/context";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, defineTool, hook, MemoryStorage, ToolResultEntry, ToolTask, UserEntry } from "@earendil-works/pi-durable";
import type { AgentChange, Extension, JsonObject, Storage } from "@earendil-works/pi-durable";
import { createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { defineWorkflow, runWorkflowDefinition } from "@ghita-m/agent-workflows";
import type { WorkflowBackend, WorkflowRunEvent } from "@ghita-m/agent-workflows";
import { ManagedAgentsDoc, openManagedAgentRuntime } from "@ghita-m/pi-durable-subagents";
import type { ManagedAgentRuntime, PrivateSpawnAgentRequest } from "@ghita-m/pi-durable-subagents";
import { Value } from "typebox/value";
import { Format } from "typebox/format";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { WorkflowSubmissionDoc } from "../packages/pi-durable-subagents/src/submissions.ts";
import { AgentService } from "../src/agent-service.ts";
import { createManagedAgentToolsExtension, readManagedAgentExecutionPolicy } from "../src/managed-agent-policy.ts";
import { ToolRegistry } from "../src/tool-registry.ts";
import { createDurableWorkflowBackend } from "../src/workflows/durable-adapter.ts";

const context = BACKGROUND_CONTEXT;
const Type = defineWorkflow.schema;
const ResultSchema = Type.Object({ answer: Type.String() }, { additionalProperties: false });
const InputSchema = Type.Object({ term: Type.String({ minLength: 1 }) }, { additionalProperties: false });
const runtimes: Array<ManagedAgentRuntime> = [];
const directories: Array<string> = [];

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((complete) => {resolve = complete;});

	return { promise, resolve };
}

function toolResponse(name: string, args: JsonObject) {
	return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
}

async function sqlitePath(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "workflow-submissions-"));
	directories.push(directory);

	return join(directory, "session.sqlite");
}

function modelSetup(responses: Array<FauxResponseStep>) {
	const faux = fauxProvider({ tokensPerSecond: 100_000, tokenSize: { min: 1, max: 1 } });
	faux.setResponses(responses);
	const models = createModels();
	models.setProvider(faux.provider);
	const model = faux.getModel();
	const ref = { provider: model.provider, modelId: model.id };

	return { faux, models, model, ref };
}

async function open(setup: ReturnType<typeof modelSetup>, storage: Storage = new MemoryStorage(), extensions: Array<Extension> = [], rootAgent?: AgentChange) {
	const runtime = await openManagedAgentRuntime({
		storage,
		models: setup.models,
		rootAgent: { model: setup.ref, ...rootAgent },
		env: () => new NodeExecutionEnv({ cwd: process.cwd() }),
		extensions,
		settings: { retry: { enabled: false } },
	});

	runtimes.push(runtime);

	return runtime;
}

function backendFor(runtime: ManagedAgentRuntime, extension?: Extension): WorkflowBackend {
	return createDurableWorkflowBackend({
		spawnPrivate: (_presetId, message, outputSchema) => runtime.service.spawnPrivate({
			message, outputSchema, config: extension === undefined ? undefined : { extensions: [extension] },
		}),
		cancelPrivate: runtime.service.cancelPrivate.bind(runtime.service),
		waitForPrivateReport: runtime.service.waitForReport.bind(runtime.service),
		waitForPrivateSubmission: runtime.service.waitForPrivateSubmission.bind(runtime.service),
	});
}

function structuredDefinition(prompt = "Find the answer.") {
	return defineWorkflow({
		name: "structured-test",
		description: "Await one structured workflow subagent call.",
		run: (_input, ctx) => ctx.agentStructured({ prompt, outputSchema: ResultSchema }),
	});
}

function recoveryGate(stage: "before" | "after") {
	let block = true;
	const reached = deferred();
	const never = deferred();

	const extension = defineExtension({
		name: "test-recovery-gate",
		hooks: [hook(ToolTask, {
			async beforeTool(call, _api, invocation) {
				if (block && stage === "before" && call.name === "submit_result") {
					reached.resolve();
					await awaitWithContext(never.promise, invocation);
				}
			},
			async afterTool(call, result, _api, invocation) {
				if (block && stage === "after" && call.name === "submit_result" && result.control?.terminate === true) {
					reached.resolve();
					await awaitWithContext(never.promise, invocation);
				}
			},
		})],
	});

	return { extension, reached: reached.promise, unblock: () => { block = false; } };
}

afterEach(async () => {
	await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
	await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

// Issue #66: exercise the installed Durable validator, scheduler, and on-disk recovery, not an emulated tool loop.
describe("structured workflow submissions", () => {
	it("validates input before building the prompt or spawning; infers builder input and result types", async () => {
		const setup = modelSetup([toolResponse("submit_result", { answer: "typed" })]);
		const runtime = await open(setup);
		const builder = vi.fn<(input: { term: string }) => string>();

		const definition = defineWorkflow({
			name: "typed-input",
			description: "Validate input before spawning.",
			async run(input, ctx) {
				const result = await ctx.agentStructured({
					inputSchema: InputSchema,
					input,
					prompt: (validated) => {
						expectTypeOf(validated).toEqualTypeOf<{ term: string }>();
						builder(validated);

						return `Explain ${validated.term}.`;
					},
					outputSchema: ResultSchema,
				});

				if (result.kind === "submitted") {expectTypeOf(result.value).toEqualTypeOf<{ answer: string }>();}

				return result;
			},
		});

		const backend = backendFor(runtime);

		await expect(runWorkflowDefinition({ backend, definition, args: { term: 1 } })).rejects.toMatchObject({
			code: "workflow_invalid_arguments", message: expect.stringContaining("/term"),
		});
		expect(builder).not.toHaveBeenCalled();
		expect(setup.faux.state.callCount).toBe(0);
		expect((await runtime.harness.snapshot(ManagedAgentsDoc, runtime.root.id, context))?.workflowPrivateConversations).toEqual([]);
		await expect(runWorkflowDefinition({ backend, definition, args: { term: "trees" } })).resolves.toMatchObject({
			result: { kind: "submitted", value: { answer: "typed" } },
		});
		expect(builder).toHaveBeenCalledWith({ term: "trees" });
		expect(await runtime.service.pendingReports()).toEqual([]);
	});

	it("uses the pre-builder schema snapshot for validation, registration, and persistence", async () => {
		const output = Type.Object({ answer: Type.String({ pattern: "^old$" }) });

		const setup = modelSetup([({ messages }) => {
			const system = messages.find((message) => message.role === "system");
			expect(system?.toolsAdded?.find(({ name }) => name === "submit_result")?.parameters).toMatchObject({ properties: { answer: { pattern: "^old$" } } });

			return toolResponse("submit_result", { answer: "old" });
		}]);

		const runtime = await open(setup);

		const definition = defineWorkflow({
			name: "snapshot", description: "Mutate the caller's schema during prompt building.",
			run: (_input, ctx) => ctx.agentStructured({
				inputSchema: InputSchema, input: { term: "trees" }, outputSchema: output,
				prompt: () => {
					Object.assign(output.properties.answer, { pattern: "^new$" });

					return "Build a prompt.";
				},
			}),
		});

		await expect(runWorkflowDefinition({ backend: backendFor(runtime), definition })).resolves.toMatchObject({
			result: { kind: "submitted", value: { answer: "old" } },
		});
		const root = await runtime.harness.snapshot(ManagedAgentsDoc, runtime.root.id, context);
		const id = root?.workflowPrivateConversations[0];

		if (id === undefined) {throw new Error("Missing child conversation.");}

		expect((await runtime.harness.snapshot(WorkflowSubmissionDoc, id, context))?.parameters).toMatchObject({ properties: { answer: { pattern: "^old$" } } });
	});

	it("rejects custom formats before spawning, rather than letting Durable accept a value TypeBox would reject", async () => {
		const format = "uppercase-only";
		Format.Set(format, (text) => /^[A-Z]+$/.test(text));

		try {
			const output = Type.Object({ answer: Type.String({ format }) });
			const args = { answer: "lowercase" };
			expect(Value.Check(output, args)).toBe(false);
			expect(validateToolArguments({ name: "submit_result", description: "Submit.", parameters: structuredClone(output) }, {
				type: "toolCall", id: "submission", name: "submit_result", arguments: args,
			})).toEqual(args);

			const setup = modelSetup([]);
			const runtime = await open(setup);

			const definition = defineWorkflow({
				name: "unsupported-format", description: "Reject a format with no shared semantics.",
				run: (_input, ctx) => ctx.agentStructured({ prompt: "Submit an answer.", outputSchema: output }),
			});

			await expect(runWorkflowDefinition({ backend: backendFor(runtime), definition })).rejects.toMatchObject({
				code: "workflow_invalid_arguments", message: expect.stringContaining('$.properties["answer"].format'),
			});
			expect((await runtime.harness.snapshot(ManagedAgentsDoc, runtime.root.id, context))?.workflowPrivateConversations).toEqual([]);
			expect(setup.faux.state.callCount).toBe(0);
		} finally {Format.Reset();}
	});

	it("rejects inherited required names even when they are not declared in properties", async () => {
		const outputSchema = Type.Object({}, { required: ["toString"], additionalProperties: false });
		const parameters = structuredClone(outputSchema);
		expect(Value.Check(parameters, {})).toBe(true);
		expect(() => {
			validateToolArguments({ name: "submit_result", description: "Submit.", parameters }, {
				type: "toolCall", id: "submission", name: "submit_result", arguments: {},
			});
		}).toThrow("toString: missing");

		const startStructured = vi.fn<NonNullable<WorkflowBackend["startStructured"]>>(async () => ({
			waitForSubmission: async () => ({ kind: "no_submission" }), cancel: async () => {},
		}));

		const definition = defineWorkflow({
			name: "inherited-required", description: "Reject a required name with no shared membership semantics.",
			run: (_input, ctx) => ctx.agentStructured({ prompt: "Submit an answer.", outputSchema }),
		});

		await expect(runWorkflowDefinition({ backend: { start: vi.fn<WorkflowBackend["start"]>(), startStructured }, definition })).rejects.toMatchObject({
			code: "workflow_invalid_arguments", message: expect.stringContaining("$.required"),
		});
		expect(startStructured).not.toHaveBeenCalled();
	});

	it("checks Durable's coerced JSON value against the same nested constraints", async () => {
		const outputSchema = Type.Object({
			items: Type.Array(Type.Object({
				count: Type.Integer({ minimum: 1 }),
				status: Type.Union([Type.Literal("ready"), Type.Null()]),
				format: Type.Optional(Type.String({ minLength: 1, maxLength: 1, pattern: "^.$" })),
			}, { additionalProperties: false }), { minItems: 1 }),
		}, { additionalProperties: false });

		const runtime = await open(modelSetup([toolResponse("submit_result", { items: [{ count: "2", status: "ready", format: "😀" }] })]));

		const definition = defineWorkflow({
			name: "coerced-value", description: "Check the persisted value after Durable validates and coerces it.",
			run: (_input, ctx) => ctx.agentStructured({ prompt: "Submit an answer.", outputSchema }),
		});

		await expect(runWorkflowDefinition({ backend: backendFor(runtime), definition })).resolves.toMatchObject({
			result: { kind: "submitted", value: { items: [{ count: 2, status: "ready", format: "😀" }] } },
		});
	});

	it("rejects TypeBox-only refinements and non-portable schema keywords before starting a backend", async () => {
		const startStructured = vi.fn<NonNullable<WorkflowBackend["startStructured"]>>();
		const backend = { start: vi.fn<WorkflowBackend["start"]>(), startStructured };

		for (const outputSchema of [
			Type.Refine(ResultSchema, () => false),
			Type.Object({ answer: Type.Ref("answer") }),
			Type.Object({ answer: Type.String({ pattern: "[" }) }),
		]) {
			const definition = defineWorkflow({
				name: "non-portable", description: "Reject non-portable output constraints.",
				run: (_input, ctx) => ctx.agentStructured({ prompt: "Submit an answer.", outputSchema }),
			});

			await expect(runWorkflowDefinition({ backend, definition })).rejects.toMatchObject({ code: "workflow_invalid_arguments" });
		}

		expect(startStructured).not.toHaveBeenCalled();
	});

	it("rejects output primitives and arrays at the direct Durable spawn boundary", async () => {
		const setup = modelSetup([]);
		const runtime = await open(setup);

		for (const schema of [Type.String(), Type.Array(Type.String())]) {
			expectTypeOf<typeof schema>().not.toMatchTypeOf<NonNullable<PrivateSpawnAgentRequest["outputSchema"]>>();

			await expect(runtime.service.spawnPrivate({
				message: "No unsupported root should start a child.",
				// @ts-expect-error This also exercises callers that bypass the typed API in JavaScript.
				outputSchema: schema,
			})).rejects.toThrow('type "object" at the root');
		}

		expect(setup.faux.state.callCount).toBe(0);
		expect((await runtime.harness.snapshot(ManagedAgentsDoc, runtime.root.id, context))?.workflowPrivateConversations).toEqual([]);
	});

	it.each(["tools", "modelTools"] as const)("adds submit_result to an inherited %s allowlist without widening it", async (filter) => {
		const setup = modelSetup([({ messages }) => {
			const system = messages.find((message) => message.role === "system");
			expect(system?.toolsAdded?.map(({ name }) => name)).toEqual(["read", "submit_result"]);

			return toolResponse("submit_result", { answer: "inherited" });
		}]);

		const runtime = await open(setup, new MemoryStorage(), [], { [filter]: [createReadTool()] });

		await expect(runWorkflowDefinition({ backend: backendFor(runtime), definition: structuredDefinition() })).resolves.toMatchObject({
			result: { kind: "submitted", value: { answer: "inherited" } },
		});
		expect((await runtime.root.agent(context)).tools.map(({ name }) => name)).toEqual(["read"]);
	});

	it("offers preset tools and a model-only submission tool, then corrects invalid arguments in the same Pi child", async () => {
		const setup = modelSetup([
			({ messages }) => {
				const system = messages.find((message) => message.role === "system");
				expect(system?.toolsAdded?.map(({ name }) => name).sort()).toEqual(["codemode", "read", "submit_result"]);
				expect(system?.toolsAdded?.find(({ name }) => name === "submit_result")?.parameters).toEqual(ResultSchema);
				expect(system?.sections?.workflow_submission).toContain("calling submit_result");
				expect(system?.sections?.instructions).toContain("Preset-specific instructions.");

				return toolResponse("submit_result", { stray: true });
			},
			({ messages }) => {
				expect(messages.filter(({ role }) => role === "user")).toHaveLength(1);
				const result = messages.find((message) => message.role === "toolResult" && message.toolName === "submit_result");
				expect(result).toMatchObject({ role: "toolResult", isError: true, content: [expect.objectContaining({ text: expect.stringContaining("Validation failed") })] });

				return toolResponse("submit_result", { answer: "corrected" });
			},
		]);

		const policy = readManagedAgentExecutionPolicy(undefined);
		const managedTools = createManagedAgentToolsExtension(policy);
		const write = createWriteTool();
		const runtime = await open(setup, new MemoryStorage(), [managedTools], { tools: [write], modelTools: [write] });
		const modelRegistry = new ModelRegistry(await ModelRuntime.create({ refreshOnCreate: false, modelsPath: null }));
		vi.spyOn(modelRegistry, "find").mockReturnValue(setup.model);
		vi.spyOn(modelRegistry, "hasConfiguredAuth").mockReturnValue(true);
		const preset = { id: "structured-review", description: "Fixture", instructions: "Preset-specific instructions.", tools: ["read"], codemode: true };

		const service = new AgentService({
			harness: runtime.harness, root: runtime.root, runtimeService: runtime.service, cwd: process.cwd(), modelRegistry,
			parentModel: setup.ref, parentThinking: "off", codemodeExtension: runtime.extensions.codeMode,
			toolRegistry: new ToolRegistry([runtime.extensions.codingTools, managedTools]),
			presets: { entries: new Map([[preset.id, { preset }]]), valid: new Map([[preset.id, preset]]) },
			executionPolicy: policy, managedAgentToolsExtension: managedTools,
		});

		const definition = defineWorkflow({
			name: "preset-test", description: "Use an actual Pi preset with the submission tool.",
			run: (_input, ctx) => ctx.agentStructured({ prompt: "Check the project.", presetId: preset.id, outputSchema: ResultSchema }),
		});

		await expect(runWorkflowDefinition({ backend: createDurableWorkflowBackend(service), definition })).resolves.toMatchObject({
			result: { kind: "submitted", value: { answer: "corrected" } },
		});
		expect(setup.faux.state.callCount).toBe(2);
		const state = await runtime.harness.snapshot(ManagedAgentsDoc, runtime.root.id, context);
		expect(state?.workflowPrivateConversations).toHaveLength(1);
		const id = state?.workflowPrivateConversations[0];

		if (id === undefined) {throw new Error("Expected a workflow subagent conversation.");}

		const child = await runtime.harness.conversation(id, context);
		const transcript = await child?.context(context);
		expect(transcript?.entries.filter(UserEntry.is)).toHaveLength(1);
		expect(transcript?.entries.filter(ToolResultEntry.is).map(({ data }) => data.diagnostics)).toEqual([
			[expect.objectContaining({ code: "invalid_arguments" })], [],
		]);
	});

	it.each([false, true])("returns no_submission for valid-looking final text (invalid tool call first: %s)", async (invalidFirst) => {
		const text = fauxAssistantMessage('{"answer":"not submitted"}');
		const setup = modelSetup(invalidFirst ? [toolResponse("submit_result", { wrong: true }), text] : [text]);
		const runtime = await open(setup);
		const outcome = await runWorkflowDefinition({ backend: backendFor(runtime), definition: structuredDefinition() });

		if (invalidFirst) {
			expect(outcome.result).toEqual({ kind: "no_submission", diagnostic: { code: "invalid_arguments", message: expect.stringContaining("Validation failed for tool") } });
		} else {
			expect(outcome.result).toEqual({ kind: "no_submission" });
		}
	});

	it("fails unsupported structured backends explicitly, even in parallel, and never starts a text child", async () => {
		const start = vi.fn<WorkflowBackend["start"]>();

		const definition = defineWorkflow({
			name: "unsupported", description: "Reject unsupported backends.",
			run: (_input, ctx) => ctx.parallel([() => ctx.agentStructured({ prompt: "No fallback.", outputSchema: ResultSchema })]),
		});

		await expect(runWorkflowDefinition({ backend: { start }, definition })).rejects.toMatchObject({ code: "workflow_structured_unsupported" });
		expect(start).not.toHaveBeenCalled();
	});

	it("persists the first valid call and waits for a mixed tool round and all later work to settle", async () => {
		const entered = deferred();
		const finish = deferred();

		const inspectPreset = defineTool({ name: "inspect_preset", description: "Extra preset tool.", parameters: Type.Object({}),
			async execute() {return { output: [{ type: "text", text: "Preset tool ran." }] };},
		});

		const preset = defineExtension({ name: "test-preset", tools: [inspectPreset] });

		const setup = modelSetup([
			fauxAssistantMessage([
				fauxToolCall("submit_result", { answer: "winner" }),
				fauxToolCall("submit_result", { answer: "same round" }),
				fauxToolCall("inspect_preset", {}),
			], { stopReason: "toolUse" }),
			async ({ messages }) => {
				expect(messages.some((message) => message.role === "toolResult" && message.toolName === "inspect_preset" && !message.isError)).toBe(true);
				entered.resolve();
				await finish.promise;

				return fauxAssistantMessage([
					fauxToolCall("submit_result", { answer: "too late" }), fauxToolCall("submit_result", { answer: "also too late" }),
				], { stopReason: "toolUse" });
			},
		]);

		const runtime = await open(setup, new MemoryStorage(), [preset]);
		const request = await runtime.service.spawnPrivate({ message: "Mixed tools.", outputSchema: ResultSchema, config: { extensions: [preset] } });
		const settled = vi.fn();

		const waiting = runtime.service.waitForPrivateSubmission(request).then((value) => {settled();

 return value;});

		void waiting.catch(() => undefined);

		try {
			await entered.promise;
			const doc = await runtime.harness.snapshot(WorkflowSubmissionDoc, request.conversationId, context);
			expect(doc?.result).toEqual({ kind: "submitted", value: { answer: "winner" } });
			expect(settled).not.toHaveBeenCalled();
		} finally {finish.resolve();}

		await expect(waiting).resolves.toEqual({ kind: "submitted", value: { answer: "winner" } });
		expect(setup.faux.state.callCount).toBe(2);
	});

	it("keeps independent schemas and values for matching prompts, excludes the tool from nested tools and forks, and still returns plain text", async () => {
		const started = deferred();
		const release = deferred();
		let structuredRequests = 0;
		const NumberSchema = Type.Object({ count: Type.Number() }, { additionalProperties: false });

		const respond: FauxResponseStep = async ({ messages }) => {
			const definitions = messages.flatMap((message) => message.role === "system" ? message.toolsAdded ?? [] : []);
			const submit = definitions.find(({ name }) => name === "submit_result");

			if (submit === undefined) {return fauxAssistantMessage("plain text");}

			structuredRequests++;

			if (structuredRequests === 2) {started.resolve();}

			await release.promise;

			return toolResponse("submit_result", Value.Check(submit.parameters, { answer: "left" }) ? { answer: "left" } : { count: 7 });
		};

		const runtime = await open(modelSetup([respond, respond, respond]));

		const definition = defineWorkflow({
			name: "isolate", description: "Keep two private structured calls and one text call independent.",
			async run(_input, ctx) {
				const left = ctx.agentStructured({ prompt: "Same prompt.", label: "same", outputSchema: ResultSchema });
				const right = ctx.agentStructured({ prompt: "Same prompt.", label: "same", outputSchema: NumberSchema });
				const text = ctx.agent("Same prompt.", { label: "same" });

				return { left: await left, right: await right, text: await text };
			},
		});

		const running = runWorkflowDefinition({ backend: backendFor(runtime), definition });
		void running.catch(() => undefined);

		try {
			await started.promise;
			const state = await runtime.harness.snapshot(ManagedAgentsDoc, runtime.root.id, context);
			const children = await Promise.all((state?.workflowPrivateConversations ?? []).map((id) => runtime.harness.conversation(id, context)));
			expect(children).toHaveLength(3);
			let found = 0;

			for (const child of children) {
				const agent = await child?.agent(context);

				if (child === undefined || !agent?.tools.some(({ name }) => name === "submit_result")) {continue;}

				found++;
				expect(agent.callable.some(({ name }) => name === "submit_result")).toBe(false);
				const input = (await child.context(context)).entries.find(UserEntry.is);

				if (input === undefined) {throw new Error("Missing submitted input.");}

				const fork = await child.fork(input.id, { ownership: { kind: "ownerless" } }, context);
				expect((await fork.agent(context)).tools.some(({ name }) => name === "submit_result")).toBe(false);
			}

			expect(found).toBe(2);
			expect((await runtime.root.agent(context)).tools.some(({ name }) => name === "submit_result")).toBe(false);
		} finally {release.resolve();}

		await expect(running).resolves.toMatchObject({ result: {
			left: { kind: "submitted", value: { answer: "left" } }, right: { kind: "submitted", value: { count: 7 } }, text: "plain text",
		} });
	});

	it("keeps cancellation distinct from no submission, even after acceptance", async () => {
		const setup = modelSetup([toolResponse("submit_result", { answer: "won" })]);
		const gate = recoveryGate("after");
		const runtime = await open(setup, new MemoryStorage(), [gate.extension]);
		const controller = new AbortController();
		const running = runWorkflowDefinition({ backend: backendFor(runtime, gate.extension), definition: structuredDefinition(), signal: controller.signal });
		void running.catch(() => undefined);
		await gate.reached;
		controller.abort();
		await expect(running).rejects.toMatchObject({ name: "AbortError" });
		expect((await runtime.harness.inspect(context)).submissions).toEqual([]);
	});

	it("rejects a backend AbortError in parallel without a classifier and cancels outstanding siblings", async () => {
		const controller = new AbortController();
		const error = new DOMException("Backend cancelled the request.", "AbortError");
		const events: Array<WorkflowRunEvent> = [];
		const finish = deferred();
		const cancelText = vi.fn(async () => {finish.resolve();});

		const backend: WorkflowBackend = {
			async start() {return { waitForReport: async () => {
				await finish.promise;

				return null;
			}, cancel: cancelText };},
			async startStructured() {return { waitForSubmission: async () => {throw error;}, cancel: async () => {} };},
		};

		const definition = defineWorkflow({
			name: "backend-abort", description: "Propagate structured cancellation without aborting the invocation signal.",
			run: (_input, ctx) => ctx.parallel([
				() => ctx.agent("Wait for sibling.", { label: "text" }).then(() => undefined),
				() => ctx.agentStructured({ prompt: "Cancel this child.", outputSchema: ResultSchema, label: "structured" }).then(() => undefined),
			]),
		});

		await expect(runWorkflowDefinition({ backend, definition, signal: controller.signal, observer: (event) => events.push(event) })).rejects.toBe(error);
		expect(controller.signal.aborted).toBe(false);
		expect(cancelText).toHaveBeenCalledOnce();
		expect(events).toEqual([
			expect.objectContaining({ type: "run.started" }),
			expect.objectContaining({ type: "agent.status", label: "text", status: "starting" }),
			expect.objectContaining({ type: "agent.status", label: "structured", status: "starting" }),
			expect.objectContaining({ type: "agent.status", label: "text", status: "running" }),
			expect.objectContaining({ type: "agent.status", label: "structured", status: "running" }),
			expect.objectContaining({ type: "agent.status", label: "structured", status: "cancelled" }),
			expect.objectContaining({ type: "agent.status", label: "text", status: "cancelled" }),
			expect.objectContaining({ type: "run.settled", status: "cancelled" }),
		]);
	});

	it.each([
		{ failChild: true, failSibling: false },
		{ failChild: false, failSibling: true },
		{ failChild: true, failSibling: true },
	])("preserves structured cancellation when cleanup fails (child: $failChild, sibling: $failSibling)", async ({ failChild, failSibling }) => {
		const primary = new DOMException("Backend cancelled the request.", "AbortError");
		const events: Array<WorkflowRunEvent> = [];
		const observedFailure = vi.fn();
		const releaseSibling = deferred();

		const cancelStructured = vi.fn(async () => {
			if (failChild) {throw new Error("private child cleanup details\u001b[0m");}
		});

		const cancelText = vi.fn(async () => {
			await releaseSibling.promise;

			if (failSibling) {throw new Error("private sibling cleanup details\u001b[0m");}
		});

		const backend: WorkflowBackend = {
			async start() {return { waitForReport: async () => {
				await releaseSibling.promise;

				return null;
			}, cancel: cancelText };},
			async startStructured() {return { waitForSubmission: async () => {throw primary;}, cancel: cancelStructured };},
		};

		const definition = defineWorkflow({
			name: "cancel-cleanup", description: "Preserve the cancellation when cleanup fails.",
			run: (_input, ctx) => ctx.parallel([
				() => ctx.agent("Wait for sibling.", { label: "text" }).then(() => undefined),
				async () => {
					try {await ctx.agentStructured({ prompt: "Cancel this child.", outputSchema: ResultSchema, label: "structured" });}
					catch (error) {observedFailure(error); throw error;}
				},
			]),
		});

		const running = runWorkflowDefinition({ backend, definition, observer: (event) => events.push(event) });
		void running.catch(() => undefined);

		try {
			await vi.waitFor(() => expect(cancelText).toHaveBeenCalledOnce());
			expect(events.some((event) => event.type === "run.settled")).toBe(false);
		} finally {releaseSibling.resolve();}

		await expect(running).rejects.toBe(primary);
		expect(observedFailure.mock.calls[0]?.[0]).toBe(primary);
		expect(cancelStructured).toHaveBeenCalledOnce();
		expect(cancelText).toHaveBeenCalledOnce();
		expect(events.flatMap((event) => event.type === "agent.status" && event.status === "cancelled" ? [event.label] : [])).toEqual(["structured", "text"]);
		expect(events.flatMap((event) => event.type === "log" ? [event.message] : [])).toEqual([
			...(failChild ? ["Cleanup failed for a cancelled structured workflow subagent."] : []),
			...(failSibling ? ["Cleanup failed while cancelling outstanding workflow subagents."] : []),
		]);
		expect(events.at(-1)).toMatchObject({ type: "run.settled", status: "cancelled" });
	});

	it("blocks both kinds of agent start in delayed parallel siblings after independent cancellation", async () => {
		const release = deferred();
		const finished = deferred();
		const controller = new AbortController();
		const error = new DOMException("Backend cancelled the request.", "AbortError");
		const events: Array<WorkflowRunEvent> = [];
		const start = vi.fn<WorkflowBackend["start"]>(async () => ({ waitForReport: async () => null, cancel: async () => {} }));

		const startStructured = vi.fn<NonNullable<WorkflowBackend["startStructured"]>>(async () => ({
			waitForSubmission: async () => {throw error;}, cancel: async () => {},
		}));

		const definition = defineWorkflow({
			name: "delayed-sibling", description: "Prevent delayed work after a parallel call cancels the invocation.",
			run: (_input, ctx) => ctx.parallel([
				async () => {
					await release.promise;
					await Promise.allSettled([
						ctx.agent("Delayed text."),
						ctx.agentStructured({ prompt: "Delayed structured.", outputSchema: ResultSchema }),
					]);
					finished.resolve();
				},
				() => ctx.agentStructured({ prompt: "Cancel this child.", outputSchema: ResultSchema }).then(() => undefined),
			]),
		});

		await expect(runWorkflowDefinition({
			backend: { start, startStructured }, definition, signal: controller.signal, observer: (event) => events.push(event),
		})).rejects.toBe(error);
		expect(controller.signal.aborted).toBe(false);
		expect(events.at(-1)).toMatchObject({ type: "run.settled", status: "cancelled" });
		const settledEventCount = events.length;
		release.resolve();
		await finished.promise;

		expect(start).not.toHaveBeenCalled();
		expect(startStructured).toHaveBeenCalledOnce();
		expect(events).toHaveLength(settledEventCount);
	});

	it("reports independent Durable request cancellation as cancelled rather than failed", async () => {
		const setup = modelSetup([toolResponse("submit_result", { answer: "not accepted" })]);
		const gate = recoveryGate("before");
		const runtime = await open(setup, new MemoryStorage(), [gate.extension]);
		const spawn = vi.spyOn(runtime.service, "spawnPrivate");
		const events: Array<WorkflowRunEvent> = [];
		const running = runWorkflowDefinition({ backend: backendFor(runtime, gate.extension), definition: structuredDefinition(), observer: (event) => events.push(event) });
		void running.catch(() => undefined);

		await gate.reached;
		const request = await spawn.mock.results[0]?.value;

		if (request === undefined) {throw new Error("Missing accepted request.");}

		await runtime.service.cancelPrivate(request);
		await expect(running).rejects.toMatchObject({ name: "AbortError" });
		expect(events).toEqual([
			expect.objectContaining({ type: "run.started" }),
			expect.objectContaining({ type: "agent.status", status: "starting" }),
			expect.objectContaining({ type: "agent.status", status: "running" }),
			expect.objectContaining({ type: "agent.status", status: "cancelled" }),
			expect.objectContaining({ type: "run.settled", status: "cancelled" }),
		]);
	});

	it("keeps the previous handling of unclassified, independent text backend AbortErrors", async () => {
		const error = new DOMException("Text report wait failed.", "AbortError");

		const backend: WorkflowBackend = {
			async start() {return { waitForReport: async () => {throw error;}, cancel: async () => {} };},
		};

		const definition = defineWorkflow({
			name: "text-abort", description: "Keep the ordinary failure behavior for text requests.",
			run: (_input, ctx) => ctx.parallel([() => ctx.agent("Read a text report.")]),
		});

		const events: Array<WorkflowRunEvent> = [];

		await expect(runWorkflowDefinition({ backend, definition, observer: (event) => events.push(event) })).resolves.toMatchObject({ result: [null] });
		expect(events.slice(-2)).toEqual([
			expect.objectContaining({ type: "agent.status", status: "failed" }),
			expect.objectContaining({ type: "run.settled", status: "completed" }),
		]);
	});

	it.each(["text", "structured"] as const)("keeps cleanup failures fatal after a non-cancellation %s failure", async (kind) => {
		const initial = kind === "text" ? new DOMException("Text report wait failed.", "AbortError") : new Error("Structured wait failed.");
		const cleanup = new Error("Cancel failed.");
		const cancel = vi.fn(async () => {throw cleanup;});

		const backend: WorkflowBackend = {
			async start() {return { waitForReport: async () => {throw initial;}, cancel };},
			async startStructured() {return { waitForSubmission: async () => {throw initial;}, cancel };},
		};

		const definition = defineWorkflow({
			name: "ordinary-cleanup-failure", description: "Keep the ordinary failure behavior when cleanup also fails.",
			async run(_input, ctx) {
				if (kind === "text") {await ctx.agent("Read a text report.");}
				else {await ctx.agentStructured({ prompt: "Submit an answer.", outputSchema: ResultSchema });}
			},
		});

		const events: Array<WorkflowRunEvent> = [];

		await expect(runWorkflowDefinition({ backend, definition, observer: (event) => events.push(event) })).rejects.toBe(cleanup);
		expect(cancel).toHaveBeenCalledOnce();
		expect(events.slice(-2)).toEqual([
			expect.objectContaining({ type: "agent.status", status: "failed" }),
			expect.objectContaining({ type: "run.settled", status: "failed" }),
		]);
	});

	it("rejects runtime errors rather than translating them into no_submission", async () => {
		const runtime = await open(modelSetup([fauxAssistantMessage("", { stopReason: "error", errorMessage: "injected model failure" })]));
		await expect(runWorkflowDefinition({ backend: backendFor(runtime), definition: structuredDefinition() })).rejects.toMatchObject({
			code: "managed_agent_runtime_failure", message: expect.stringContaining("injected model failure"),
		});
	});

	it.each(["before", "after"] as const)("restores the schema and registration on reopen when interrupted %s the first valid commit", async (stage) => {
		const setup = modelSetup([toolResponse("submit_result", { answer: "durable" })]);
		const path = await sqlitePath();
		const gate = recoveryGate(stage);
		const runtime = await open(setup, await openNodeSqliteStorage(path), [gate.extension]);
		const request = await runtime.service.spawnPrivate({ message: "Resume this call.", outputSchema: ResultSchema, config: { extensions: [gate.extension] } });
		await gate.reached;
		expect((await runtime.harness.snapshot(WorkflowSubmissionDoc, request.conversationId, context))?.result)
			.toEqual(stage === "before" ? null : { kind: "submitted", value: { answer: "durable" } });
		await runtime.close();

		gate.unblock();
		const reopened = await open(setup, await openNodeSqliteStorage(path), [gate.extension]);
		await expect(reopened.service.waitForPrivateSubmission(request)).resolves.toEqual({ kind: "submitted", value: { answer: "durable" } });
		const child = await reopened.harness.conversation(request.conversationId, context);
		const transcript = await child?.context(context);
		const result = transcript?.messages.find((message) => message.role === "toolResult" && message.toolName === "submit_result");
		expect(result).toMatchObject({ isError: false, content: [{ type: "text", text: stage === "before" ? "Result accepted." : "A result has already been accepted for this request." }] });
		expect(setup.faux.state.callCount).toBe(1);
	});

	it("fails recovery before running a child whose persisted registration is missing", async () => {
		const setup = modelSetup([toolResponse("submit_result", { answer: "not accepted" })]);
		const path = await sqlitePath();
		const gate = recoveryGate("before");
		const runtime = await open(setup, await openNodeSqliteStorage(path), [gate.extension]);
		const request = await runtime.service.spawnPrivate({ message: "Missing definition.", outputSchema: ResultSchema, config: { extensions: [gate.extension] } });
		await gate.reached;
		await runtime.root.commit(async (tx) => {
			(await tx.doc(WorkflowSubmissionDoc, request.conversationId)).parameters = null;
		}, context);
		await runtime.close();
		gate.unblock();

		await expect(open(setup, await openNodeSqliteStorage(path), [gate.extension])).rejects.toMatchObject({
			code: "managed_agent_runtime_failure", message: expect.stringContaining("Missing structured workflow submission registration"),
		});
		expect(setup.faux.state.callCount).toBe(1);
	});
});
