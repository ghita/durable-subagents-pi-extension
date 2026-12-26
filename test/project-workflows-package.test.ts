import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { createWorkflowManager, defineWorkflow } from "@ghita-m/agent-workflows";
import type { WorkflowBackend, WorkflowBackendRun, WorkflowContext, WorkflowRunEvent, WorkflowStructuredAgentCall } from "@ghita-m/agent-workflows";

const directories: Array<string> = [];

async function temporaryDirectory(): Promise<string> {
	const path = await mkdtemp(join(tmpdir(), "agent-workflows-package-"));
	directories.push(path);

	return path;
}

async function createProject(source: string): Promise<{ projectDirectory: string; approvalDirectory: string }> {
	const projectDirectory = await temporaryDirectory();
	const approvalDirectory = join(projectDirectory, "user-approval-state");
	const workflows = join(projectDirectory, ".agents", "workflows");
	await mkdir(workflows, { recursive: true });
	await writeFile(join(workflows, "workflow.js"), source, "utf8");

	return { projectDirectory, approvalDirectory };
}

function deferred<T>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((settle) => { resolve = settle; });

	return { promise, resolve };
}

afterEach(async () => {
	await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("standalone @ghita-m/agent-workflows package", () => {
	it("infers typed inputs and outputs for unified structured ctx.agent calls", () => {
		const Type = defineWorkflow.schema;

		const call = (ctx: WorkflowContext) => ctx.agent({
			inputSchema: Type.Object({ topic: Type.String() }),
			input: { topic: "typed" },
			prompt: ({ topic }) => {
				expectTypeOf(topic).toEqualTypeOf<string>();

				return topic;
			},
			outputSchema: Type.Object({ answer: Type.String() }),
		});

		expectTypeOf(call).toBeFunction();
	});

	it.each(["Type.String()", "Type.Array(Type.String())"])("rejects a dynamically loaded output root of %s before starting a child", async (expression) => {
		const Type = defineWorkflow.schema;
		expectTypeOf(Type.String()).not.toMatchTypeOf<WorkflowStructuredAgentCall<ReturnType<typeof Type.Object>>["outputSchema"]>();
		expectTypeOf(Type.Array(Type.String())).not.toMatchTypeOf<WorkflowStructuredAgentCall<ReturnType<typeof Type.Object>>["outputSchema"]>();

		const project = await createProject([
			"const Type = defineWorkflow.schema;",
			"export default defineWorkflow({",
			"  name: 'unsupported-root', description: 'Reject non-object output roots.',",
			`  run: (_input, ctx) => ctx.agent({ prompt: 'Submit.', outputSchema: ${expression} }),`,
			"});",
		].join("\n"));

		const startStructured = vi.fn<NonNullable<WorkflowBackend["startStructured"]>>();
		const manager = createWorkflowManager({ ...project, confirm: async () => true, backend: { start: vi.fn<WorkflowBackend["start"]>(), startStructured } });
		await manager.approve();
		await expect(manager.run("unsupported-root")).rejects.toMatchObject({
			code: "workflow_invalid_arguments", message: expect.stringContaining('type "object" at the root'),
		});
		expect(startStructured).not.toHaveBeenCalled();
	});

	it("lists without evaluation, approves the folder, and runs using only an in-memory backend", async () => {
		const marker = join(await temporaryDirectory(), "evaluated.txt");

		const { projectDirectory, approvalDirectory } = await createProject([
			`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "evaluated");`,
			"export default defineWorkflow({",
			"  name: 'standalone', description: 'Exercise the host-owned backend.',",
			"  async run(input, ctx) {",
			"    const [sameA, sameB, other] = await ctx.parallel([",
			"      () => ctx.agent('same task', { presetId: 'memory', label: 'same' }),",
			"      () => ctx.agent('same task', { presetId: 'memory', label: 'same' }),",
			"      () => ctx.agent('other task', { presetId: 'memory' }),",
			"    ]);",
			"    return { input, sameA, sameB, other };",
			"  },",
			"});",
		].join("\n"));

		const started: Array<{ prompt: string; presetId: string | undefined }> = [];
		let active = 0;
		let maximumConcurrent = 0;

		const backend: WorkflowBackend = {
			async start(prompt, options) {
				started.push({ prompt, presetId: options.presetId });

				return {
					async waitForReport() {
						active++;
						maximumConcurrent = Math.max(maximumConcurrent, active);
						await Promise.resolve();
						active--;

						return `report: ${prompt}`;
					},
					async cancel() {},
				} satisfies WorkflowBackendRun;
			},
		};

		const prompts: Array<string> = [];

		const manager = createWorkflowManager({
			projectDirectory,
			approvalDirectory,
			backend,
			confirm: async ({ message }) => {prompts.push(message);

 return true;},
		});

		const initial = await manager.list();
		expect(initial).toMatchObject({ state: "untrusted", evaluated: false, workflows: [], files: [".agents/workflows/workflow.js"] });
		await expect(import("node:fs/promises").then(({ access }) => access(marker))).rejects.toMatchObject({ code: "ENOENT" });
		const approved = await manager.approve();
		expect(approved.state).toBe("trusted");
		expect(prompts[0]).toMatch(/current and future supported scripts/i);
		expect(prompts[0]).toContain("code they import");
		expect(prompts[0]).toContain("not sandboxed");
		const listing = await manager.list();
		expect(listing).toMatchObject({ state: "trusted", evaluated: true, workflows: [{ name: "standalone" }] });

		const events: Array<WorkflowRunEvent> = [];
		const outcome = await manager.run("standalone", { topic: "test" }, undefined, (event) => events.push(event));
		expect(events[0]).toMatchObject({ type: "run.started", workflowName: "standalone", seq: 1 });
		expect(events.at(-1)).toMatchObject({ type: "run.settled", status: "completed", seq: events.length });
		expect(new Set(events.map(({ runId }) => runId)).size).toBe(1);
		expect(outcome).toEqual({
			workflowName: "standalone",
			result: {
				input: { topic: "test" },
				sameA: "report: same task",
				sameB: "report: same task",
				other: "report: other task",
			},
		});
		expect(started).toEqual([
			{ prompt: "same task", presetId: "memory" },
			{ prompt: "other task", presetId: "memory" },
		]);
		expect(maximumConcurrent).toBeGreaterThan(1);
		await manager.block();
		await expect(manager.run("standalone")).rejects.toThrow(/blocked/);
		const blocked = await manager.list();
		expect(blocked).toMatchObject({ state: "blocked", evaluated: false, workflows: [] });
		await manager.reset();
		expect(await manager.list()).toMatchObject({ state: "untrusted", evaluated: false });
		expect(await manager.approve()).toMatchObject({ state: "trusted", confirmed: true });
	});

	it("surfaces a backend report rejection and cancels that failed run", async () => {
		const { projectDirectory, approvalDirectory } = await createProject(
			"export default defineWorkflow({ name: 'failure', description: 'Reject reports.', run: (_input, ctx) => ctx.agent('fail', { presetId: 'memory' }) });",
		);

		let cancels = 0;

		const manager = createWorkflowManager({
			projectDirectory,
			approvalDirectory,
			confirm: async () => true,
			backend: {
				async start() {
					return { waitForReport: async () => { throw new Error("report backend failed"); }, cancel: async () => { cancels++; } };
				},
			},
		});

		await manager.approve();
		await expect(manager.run("failure")).rejects.toThrow("report backend failed");
		expect(cancels).toBe(1);
	});

	it("cancels a handle that arrives after the workflow signal was aborted", async () => {
		const { projectDirectory, approvalDirectory } = await createProject(
			"export default defineWorkflow({ name: 'late', description: 'Cancel late handles.', run: (_input, ctx) => ctx.agent('late', { presetId: 'memory' }) });",
		);

		const startEntered = deferred<void>();
		const releaseHandle = deferred<WorkflowBackendRun>();
		let cancels = 0;
		let waits = 0;

		const manager = createWorkflowManager({
			projectDirectory,
			approvalDirectory,
			confirm: async () => true,
			backend: {
				async start() { startEntered.resolve();

 return releaseHandle.promise; },
			},
		});

		await manager.approve();
		const controller = new AbortController();
		const run = manager.run("late", {}, controller.signal);
		await startEntered.promise;
		controller.abort();
		releaseHandle.resolve({
			async waitForReport() { waits++;

 return "too late"; },
			async cancel() { cancels++; },
		});
		await expect(run).rejects.toMatchObject({ name: "AbortError" });
		expect(cancels).toBe(1);
		expect(waits).toBe(0);
	});
});
