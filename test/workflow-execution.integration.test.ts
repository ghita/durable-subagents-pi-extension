import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { JsonValue } from "@earendil-works/chord/json";
import { join } from "node:path";
import type { ManagedReportRecord, PrivateAgentRequest } from "@ghita-m/pi-durable-subagents";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	parseWorkflowRunArguments,
	runAvailableWorkflow,
} from "../src/workflows/index.ts";
import type {
	ProjectWorkflowHost,
	WorkflowAgentOptions,
} from "../src/workflows/index.ts";
import type { WorkflowBackend, WorkflowBackendRun, WorkflowRunEvent } from "@ghita-m/agent-workflows";
import { createDurableWorkflowBackend } from "../src/workflows/durable-adapter.ts";

const directories: Array<string> = [];
const priorAgentDirectory = process.env.PI_CODING_AGENT_DIR;

async function temporaryDirectory(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "pi-workflow-run-"));
	directories.push(directory);

	return directory;
}

async function approveWorkflow(projectDirectory: string, agentDirectory: string, filename: string, source: string): Promise<void> {
	const workflowDirectory = join(projectDirectory, ".agents", "workflows");
	await mkdir(workflowDirectory, { recursive: true });
	await mkdir(agentDirectory, { recursive: true });
	await writeFile(join(workflowDirectory, filename), source, "utf8");
	await writeFile(join(agentDirectory, "project-workflow-trust.json"), JSON.stringify({
		version: 1,
		projects: { [projectDirectory]: "trusted" },
	}), "utf8");
}

function hasErrorCode(error: unknown): error is { code: string } {
	return error !== null && typeof error === "object" && "code" in error && typeof error.code === "string";
}

function deferred<T = void>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((settle) => { resolve = settle; });

	return { promise, resolve };
}

type IssuedCall = { prompt: string; options: WorkflowAgentOptions; request: PrivateAgentRequest };

type FakeBehavior = {
	beforeSpawn?: (prompt: string, index: number) => Promise<void>;
	report?: (call: IssuedCall, index: number) => Promise<ManagedReportRecord | undefined>;
	cancel?: (request: PrivateAgentRequest) => Promise<void>;
};

function fakeAgentRuntime(behavior: FakeBehavior = {}) {
	const calls: Array<IssuedCall> = [];
	const callsByRequest = new Map<PrivateAgentRequest["reporterTaskId"], IssuedCall>();
	const attempts: Array<{ prompt: string; options: WorkflowAgentOptions }> = [];
	const cancelled: Array<PrivateAgentRequest> = [];
	const waiting: Array<PrivateAgentRequest["reporterTaskId"]> = [];
	let nextCallIndex = 0;
	let activeReports = 0;
	let maximumConcurrentReports = 0;

	const runtime: WorkflowBackend = {
		async start(prompt, options) {
			const index = nextCallIndex++;
			attempts.push({ prompt, options });
			await behavior.beforeSpawn?.(prompt, index);

			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: fake runtime values are monotonic opaque Durable ID stand-ins.
			const conversationId = index + 1 as PrivateAgentRequest["conversationId"];
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: fake runtime values are monotonic opaque Durable ID stand-ins.
			const reporterTaskId = index + 1 as PrivateAgentRequest["reporterTaskId"];
			const request: PrivateAgentRequest = { kind: "private", conversationId, reporterTaskId, requestOwner: "workflow" };
			const call: IssuedCall = { prompt, options, request };
			calls.push(call);
			callsByRequest.set(reporterTaskId, call);
			let cancellation: Promise<void> | undefined;

			const cancel = (): Promise<void> => {
				cancellation ??= Promise.resolve().then(async () => {cancelled.push(request); await behavior.cancel?.(request);});

				return cancellation;
			};

			return {
				async waitForReport() {
					const reportIndex = Number(request.reporterTaskId) - 1;
					waiting.push(request.reporterTaskId);
					activeReports++;
					maximumConcurrentReports = Math.max(maximumConcurrentReports, activeReports);

					try {
						let report: ManagedReportRecord | undefined;

						if (behavior.report !== undefined) {report = await behavior.report(call, reportIndex);}
						else {
						await new Promise<void>((resolve) => { setImmediate(resolve); });

						if (call.prompt === "ordinary failure") {throw new Error("Ordinary per-agent failure.");}

						if (call.prompt === "missing report") {return null;}

						if (call.prompt === "hard failure") {throw Object.assign(new Error("Faulted private reporter."), { code: "managed_agent_runtime_failure" });}

						report = {
							id: `report:${String(request.reporterTaskId)}`,
							agentName: `private:${reportIndex}`,
							text: `Report ${reportIndex + 1}: ${call.prompt}`,
							requestOwner: "workflow",
							traceContext: null,
							delivered: false,
						};
						}

						return report?.text ?? null;
					} catch (error) {
						if (runtime.isFatalError?.(error)) {throw error;}

						await cancel();

						return null;
					} finally {activeReports--;}
				},
				cancel,
			} satisfies WorkflowBackendRun;
		},
		isFatalError(error) {
			return hasErrorCode(error) &&
				(error.code === "managed_agent_runtime_failure" || error.code === "workflow_invalid_arguments");
		},
	};

	return { runtime, calls, attempts, cancelled, waiting, maximumConcurrentReports: () => maximumConcurrentReports };
}

function hostFor(backend: WorkflowBackend): ProjectWorkflowHost { return { backend }; }

async function runApproved(
	projectDirectory: string,
	agentDirectory: string,
	backend: WorkflowBackend,
	workflowName: string,
	args?: JsonValue,
	signal?: AbortSignal,
	observer?: (event: WorkflowRunEvent) => void,
) {
	return runAvailableWorkflow({
		cwd: projectDirectory,
		agentDirectory,
		globalWorkflowDirectory: join(agentDirectory, "workflows"),
		host: hostFor(backend),
		workflowName,
		args,
		signal,
		observer,
	});
}

afterEach(async () => {
	await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));

	if (priorAgentDirectory === undefined) {delete process.env.PI_CODING_AGENT_DIR;}
	else {process.env.PI_CODING_AGENT_DIR = priorAgentDirectory;}
});

describe("blocking project workflow execution", () => {
	it("forwards invocation-scoped progress events from approved workflows", async () => {
		const projectDirectory = await temporaryDirectory();
		const agentDirectory = join(projectDirectory, "agent");
		await approveWorkflow(projectDirectory, agentDirectory, "progress.js", `export default defineWorkflow({
			name: "progress",
			description: "Emit progress events.",
			run: (_input, ctx) => { ctx.phase("Researching"); ctx.log("Round complete"); return "done"; },
		});`);
		const events: Array<WorkflowRunEvent> = [];

		await runApproved(projectDirectory, agentDirectory, fakeAgentRuntime().runtime, "progress", undefined, undefined, (event) => events.push(event));

		expect(events.map(({ type }) => type)).toEqual(["run.started", "phase", "log", "run.settled"]);
		expect(events[1]).toMatchObject({ type: "phase", title: "Researching" });
		expect(events[2]).toMatchObject({ type: "log", message: "Round complete" });
	});

	it("keeps private-agent progress lifecycle-only while startup and report waiting have no safe activity source", async () => {
		const projectDirectory = await temporaryDirectory();
		const agentDirectory = join(projectDirectory, "agent");
		await approveWorkflow(projectDirectory, agentDirectory, "lifecycle.js", `export default defineWorkflow({
			name: "lifecycle",
			description: "Check lifecycle-only child progress.",
			run: (_input, ctx) => ctx.agent("private prompt must not be shown", { presetId: "review", label: "Reader" }),
		});`);
		const startup = deferred<void>();
		const reportWait = deferred<ManagedReportRecord | undefined>();

		const request: PrivateAgentRequest = {
			kind: "private",
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: Numeric branded IDs are opaque test stand-ins for Durable identifiers.
			conversationId: 1 as PrivateAgentRequest["conversationId"],
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: Numeric branded IDs are opaque test stand-ins for Durable identifiers.
			reporterTaskId: 1 as PrivateAgentRequest["reporterTaskId"],
			requestOwner: "workflow",
		};

		let reportWaiting = false;

		const backend = createDurableWorkflowBackend({
			spawnPrivate: async () => {
				await startup.promise;

				return request;
			},
			cancelPrivate: async () => undefined,
			waitForReport: async () => {
				reportWaiting = true;
				const report = await reportWait.promise;

				return report === undefined ? { kind: "no_report" } : { kind: "report", report };
			},
		});

		const events: Array<WorkflowRunEvent> = [];

		const agentStatuses = (): Array<string> => events.flatMap((event) => event.type === "agent.status" ? [event.status] : []);
		const running = runApproved(projectDirectory, agentDirectory, backend, "lifecycle", undefined, undefined, (event) => events.push(event));

		await vi.waitFor(() => expect(agentStatuses()).toEqual(["starting"]));
		expect(events.some((event) => event.type === "agent.activity")).toBe(false);

		startup.resolve();

		await vi.waitFor(() => expect(reportWaiting).toBe(true));
		expect(agentStatuses()).toEqual(["starting", "running"]);
		expect(events.some((event) => event.type === "agent.activity")).toBe(false);

		reportWait.resolve({
			id: "private-report",
			agentName: "private:0",
			text: "PRIVATE REPORT BODY",
			requestOwner: "workflow",
			traceContext: null,
			delivered: false,
		});

		await expect(running).resolves.toMatchObject({ result: "PRIVATE REPORT BODY" });
		expect(agentStatuses()).toEqual(["starting", "running", "completed"]);
		expect(events.some((event) => event.type === "agent.activity")).toBe(false);
		expect(JSON.stringify(events)).not.toContain("PRIVATE REPORT BODY");
	});

	it("refuses agent_workflow execution when the project folder is blocked", async () => {
		const projectDirectory = await temporaryDirectory();
		const agentDirectory = join(projectDirectory, "agent");
		await approveWorkflow(projectDirectory, agentDirectory, "blocked.js", "export default defineWorkflow({ name: 'blocked', description: 'blocked', run: () => 'should not run' });");
		await writeFile(join(agentDirectory, "project-workflow-trust.json"), JSON.stringify({
			version: 1,
			projects: { [projectDirectory]: "blocked" },
		}), "utf8");
		const mock = fakeAgentRuntime();

		await expect(runApproved(projectDirectory, agentDirectory, mock.runtime, "blocked")).rejects.toThrow(/No available workflow named/);
		expect(mock.calls).toEqual([]);
	});

	it("runs independent private calls concurrently and memoizes identical calls by prompt, preset, and label", async () => {
		const projectDirectory = await temporaryDirectory();
		const agentDirectory = join(projectDirectory, "agent");
		await approveWorkflow(projectDirectory, agentDirectory, "memo.js", [
			"export default defineWorkflow({",
			"  name: 'memo', description: 'Memoize one-shot subagent calls.',",
			"  async run(_input, ctx) {",
			"    const same = ctx.agent('same prompt', { presetId: 'review', label: 'left' });",
			"    const identical = ctx.agent('same prompt', { presetId: 'review', label: 'left' });",
			"    const [first, shared] = await Promise.all([same, identical]);",
			"    const sequential = await ctx.agent('same prompt', { presetId: 'review', label: 'left' });",
			"    const [sameLabelOne, sameLabelTwo] = await Promise.all([",
			"      ctx.agent('first distinct prompt', { presetId: 'review', label: 'parallel' }),",
			"      ctx.agent('second distinct prompt', { presetId: 'review', label: 'parallel' }),",
			"    ]);",
			"    const otherLabel = await ctx.agent('same prompt', { presetId: 'review', label: 'right' });",
			"    return { first, shared, sequential, sameLabelOne, sameLabelTwo, otherLabel };",
			"  },",
			"});",
		].join("\n"));
		const mock = fakeAgentRuntime();

		const result = await runApproved(projectDirectory, agentDirectory, mock.runtime, "memo");

		expect(result.result).toEqual({
			first: "Report 1: same prompt",
			shared: "Report 1: same prompt",
			sequential: "Report 1: same prompt",
			sameLabelOne: "Report 2: first distinct prompt",
			sameLabelTwo: "Report 3: second distinct prompt",
			otherLabel: "Report 4: same prompt",
		});
		expect(mock.calls.map(({ prompt, options }) => ({ prompt, options }))).toEqual([
			{ prompt: "same prompt", options: { presetId: "review", label: "left" } },
			{ prompt: "first distinct prompt", options: { presetId: "review", label: "parallel" } },
			{ prompt: "second distinct prompt", options: { presetId: "review", label: "parallel" } },
			{ prompt: "same prompt", options: { presetId: "review", label: "right" } },
		]);
		expect(mock.maximumConcurrentReports()).toBeGreaterThan(1);
		expect(mock.cancelled).toEqual([]);

		const secondRun = await runApproved(projectDirectory, agentDirectory, mock.runtime, "memo");
		expect(secondRun.result).toMatchObject({ first: "Report 5: same prompt" });
		expect(mock.calls).toHaveLength(8);
	});

	it("memoizes ordinary failures and missing reports as null outside parallel", async () => {
		const projectDirectory = await temporaryDirectory();
		const agentDirectory = join(projectDirectory, "agent");
		await approveWorkflow(projectDirectory, agentDirectory, "nulls.js", [
			"export default defineWorkflow({",
			"  name: 'nulls', description: 'Memoize ordinary failures.',",
			"  async run(_input, ctx) {",
			"    const [failedA, failedB] = await Promise.all([",
			"      ctx.agent('ordinary failure', { presetId: 'review' }),",
			"      ctx.agent('ordinary failure', { presetId: 'review' }),",
			"    ]);",
			"    const failedAgain = await ctx.agent('ordinary failure', { presetId: 'review' });",
			"    const noReport = await ctx.agent('missing report', { presetId: 'review' });",
			"    return { failedA, failedB, failedAgain, noReport };",
			"  },",
			"});",
		].join("\n"));
		const mock = fakeAgentRuntime();

		await expect(runApproved(projectDirectory, agentDirectory, mock.runtime, "nulls")).resolves.toMatchObject({
			result: { failedA: null, failedB: null, failedAgain: null, noReport: null },
		});
		expect(mock.calls.map(({ prompt }) => prompt)).toEqual(["ordinary failure", "missing report"]);
		expect(mock.waiting).toHaveLength(2);
		expect(mock.cancelled).toHaveLength(1);
	});

	it("preserves successful siblings in parallel when ordinary failures occur", async () => {
		const projectDirectory = await temporaryDirectory();
		const agentDirectory = join(projectDirectory, "agent");
		await approveWorkflow(projectDirectory, agentDirectory, "parallel.js", [
			"export default defineWorkflow({",
			"  name: 'parallel', description: 'Keep successful sibling results.',",
			"  async run(_input, ctx) {",
			"    const [failed, succeeded, missing] = await ctx.parallel([",
			"      () => ctx.agent('ordinary failure', { presetId: 'review' }),",
			"      () => ctx.agent('good result', { presetId: 'review' }),",
			"      () => ctx.agent('missing report', { presetId: 'review' }),",
			"    ]);",
			"    return { failed, succeeded, missing };",
			"  },",
			"});",
		].join("\n"));
		const mock = fakeAgentRuntime();

		await expect(runApproved(projectDirectory, agentDirectory, mock.runtime, "parallel")).resolves.toMatchObject({
			result: { failed: null, succeeded: "Report 2: good result", missing: null },
		});
	});

	it("rejects invalid arguments and hard runtime failures instead of memoizing them as null", async () => {
		const projectDirectory = await temporaryDirectory();
		const agentDirectory = join(projectDirectory, "agent");
		await approveWorkflow(projectDirectory, agentDirectory, "errors.js", [
			"export default defineWorkflow({",
			"  name: 'invalid-options', description: 'Reject legacy address options.',",
			"  run(_input, ctx) { return ctx.agent('prompt', { name: 'legacy-address', presetId: 'review' }); },",
			"});",
		].join("\n"));
		const invalidMock = fakeAgentRuntime();
		await expect(runApproved(projectDirectory, agentDirectory, invalidMock.runtime, "invalid-options"))
			.rejects.toMatchObject({ code: "workflow_invalid_arguments" });
		expect(invalidMock.calls).toEqual([]);

		const hardSource = [
			"export default defineWorkflow({",
			"  name: 'hard-error', description: 'Propagate runtime failures.',",
			"  async run(_input, ctx) {",
			"    try { await ctx.agent('hard failure', { presetId: 'review' }); } catch {}",
			"    return ctx.agent('hard failure', { presetId: 'review' });",
			"  },",
			"});",
		].join("\n");

		await approveWorkflow(projectDirectory, agentDirectory, "errors.js", hardSource);
		const hardMock = fakeAgentRuntime();
		await expect(runApproved(projectDirectory, agentDirectory, hardMock.runtime, "hard-error"))
			.rejects.toThrow("Faulted private reporter.");
		expect(hardMock.calls).toHaveLength(2);
		expect(hardMock.cancelled).toHaveLength(2);
	});

	it("surfaces pre-acceptance spawn setup failures as hard errors and retries identical calls", async () => {
		const projectDirectory = await temporaryDirectory();
		const agentDirectory = join(projectDirectory, "agent");
		await approveWorkflow(projectDirectory, agentDirectory, "spawn-failure.js", [
			"export default defineWorkflow({",
			"  name: 'spawn-failure', description: 'Do not map setup failures to null.',",
			"  async run(_input, ctx) {",
			"    const options = { presetId: 'scout', label: 'scout setup' };",
			"    try { await ctx.agent('model setup failure', options); } catch {}",
			"    return ctx.parallel([",
			"      () => ctx.agent('model setup failure', options),",
			"      () => ctx.agent('ordinary failure', { presetId: 'review' }),",
			"    ]);",
			"  },",
			"});",
		].join("\n"));

		const mock = fakeAgentRuntime({
			beforeSpawn: async (prompt) => {
				if (prompt === "model setup failure") {throw new Error('Preset scout model "provider/model" is unavailable.');}
			},
		});

		await expect(runApproved(projectDirectory, agentDirectory, mock.runtime, "spawn-failure"))
			.rejects.toMatchObject({
				code: "workflow_backend_start_failure",
				message: expect.stringContaining('Preset scout model "provider/model" is unavailable.'),
			});
		expect(mock.attempts.map(({ prompt }) => prompt)).toEqual([
			"model setup failure",
			"model setup failure",
			"ordinary failure",
		]);
		expect(mock.calls.map(({ prompt }) => prompt)).toEqual(["ordinary failure"]);
		expect(mock.cancelled).toHaveLength(1);
	});

	it("cancels accepted workflow subagents and leaves another run's work alone", async () => {
		const projectDirectory = await temporaryDirectory();
		const agentDirectory = join(projectDirectory, "agent");
		await approveWorkflow(projectDirectory, agentDirectory, "cancel.js", [
			"export default defineWorkflow({",
			"  name: 'cancel-me', description: 'Wait until the invocation is cancelled.',",
			"  run(_input, ctx) { return ctx.agent('same task', { presetId: 'review', label: 'same' }); },",
			"});",
		].join("\n"));
		const waitStarted = deferred<void>();
		const pendingReports = new Map<PrivateAgentRequest["reporterTaskId"], (report: ManagedReportRecord | undefined) => void>();

		const mock = fakeAgentRuntime({
			report: (call, index) => {
				if (call.prompt !== "same task") {throw new Error("Unexpected prompt.");}

				if (index > 0) {
					return Promise.resolve({
							id: `report:${String(call.request.reporterTaskId)}`,
						agentName: `private:${index}`,
						text: `Report ${index + 1}: ${call.prompt}`,
						requestOwner: "workflow",
						traceContext: null,
						delivered: false,
					});
				}

				waitStarted.resolve();

				return new Promise((resolve) => { pendingReports.set(call.request.reporterTaskId, resolve); });
			},
			cancel: async (request) => { pendingReports.get(request.reporterTaskId)?.(undefined); },
		});

		const controller = new AbortController();
		const firstRun = runApproved(projectDirectory, agentDirectory, mock.runtime, "cancel-me", undefined, controller.signal);
		await waitStarted.promise;
		const secondRun = await runApproved(projectDirectory, agentDirectory, mock.runtime, "cancel-me");
		controller.abort(new DOMException("Cancelled by test.", "AbortError"));

		await expect(firstRun).rejects.toMatchObject({ name: "AbortError" });
		expect(secondRun.result).toBe("Report 2: same task");
		expect(mock.calls).toHaveLength(2);
		expect(mock.cancelled.map(({ reporterTaskId }) => reporterTaskId)).toEqual([1]);
	});

	it("cancels a request whose private spawn is still in progress", async () => {
		const projectDirectory = await temporaryDirectory();
		const agentDirectory = join(projectDirectory, "agent");
		await approveWorkflow(projectDirectory, agentDirectory, "spawn-cancel.js", [
			"export default defineWorkflow({",
			"  name: 'spawn-cancel', description: 'Cancel while spawning.',",
			"  run(_input, ctx) { return ctx.agent('waiting spawn', { presetId: 'review' }); },",
			"});",
		].join("\n"));
		const spawnStarted = deferred<void>();
		const allowSpawn = deferred<void>();

		const mock = fakeAgentRuntime({
			beforeSpawn: async () => { spawnStarted.resolve(); await allowSpawn.promise; },
		});

		const controller = new AbortController();
		const execution = runApproved(projectDirectory, agentDirectory, mock.runtime, "spawn-cancel", undefined, controller.signal);
		await spawnStarted.promise;
		controller.abort(new DOMException("Cancelled during spawn.", "AbortError"));
		allowSpawn.resolve();

		await expect(execution).rejects.toMatchObject({ name: "AbortError" });
		expect(mock.cancelled).toHaveLength(1);
		expect(mock.cancelled[0]).toMatchObject({ reporterTaskId: 1, requestOwner: "workflow" });
	});

	it("parses JSON command arguments and runs only a trusted workflow", async () => {
		expect(parseWorkflowRunArguments('"review a path" {"path":"src/file.ts"}')).toEqual({
			workflowName: "review a path",
			args: { path: "src/file.ts" },
		});
		expect(parseWorkflowRunArguments("review")).toEqual({ workflowName: "review", args: {} });
		expect(() => parseWorkflowRunArguments("review not-json")).toThrow(/valid JSON/);

		const projectDirectory = await temporaryDirectory();
		const agentDirectory = join(projectDirectory, "agent");
		await approveWorkflow(projectDirectory, agentDirectory, "approved.js", [
			"export default defineWorkflow({ name: 'approved', description: 'Return the JSON input.', run: (input) => input });",
		].join("\n"));
		const mock = fakeAgentRuntime();
		await expect(runApproved(projectDirectory, agentDirectory, mock.runtime, "approved", { path: "src" }))
			.resolves.toEqual({ workflowName: "approved", result: { path: "src" } });
		await expect(runApproved(projectDirectory, agentDirectory, mock.runtime, "not-approved"))
			.rejects.toThrow(/No available workflow named/);

	});
});
