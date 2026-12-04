import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentService } from "../src/agent-service.ts";
import { registerProjectWorkflows } from "../src/project-workflows.ts";
import { parseWorkflowRunArguments, runProjectWorkflow } from "../src/workflow-execution.ts";

const directories: string[] = [];
let priorAgentDirectory: string | undefined;

async function temporaryDirectory(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "pi-workflow-run-"));
	directories.push(directory);
	return directory;
}

function projectContext(projectDirectory: string, confirmed = true): {
	context: ExtensionContext;
	command: { handler(args: string, context: ExtensionContext): Promise<void> };
	notifications: Array<{ message: string; level: string }>;
	confirmations: number;
} {
	const notifications: Array<{ message: string; level: string }> = [];
	const state = { confirmations: 0 };
	const context = {
		cwd: projectDirectory,
		hasUI: true,
		signal: undefined,
		ui: {
			notify: (message: string, level: string) => notifications.push({ message, level }),
			confirm: async () => { state.confirmations++; return confirmed; },
		},
	} as unknown as ExtensionContext;
	let command: { handler(args: string, context: ExtensionContext): Promise<void> } | undefined;
	registerProjectWorkflows({
		registerCommand: (_name: string, options: { handler(args: string, context: ExtensionContext): Promise<void> }) => { command = options; },
	} as unknown as ExtensionAPI);
	return {
		context,
		get command() { return command!; },
		notifications,
		get confirmations() { return state.confirmations; },
	};
}

async function approveWorkflow(projectDirectory: string, agentDirectory: string, filename: string, source: string): Promise<void> {
	process.env.PI_CODING_AGENT_DIR = agentDirectory;
	const workflowDirectory = join(projectDirectory, ".agents", "workflows");
	await mkdir(workflowDirectory, { recursive: true });
	await writeFile(join(workflowDirectory, filename), source, "utf8");
	const fixture = projectContext(projectDirectory);
	await fixture.command.handler("approve", fixture.context);
	expect(fixture.notifications.at(-1)?.message).toContain("Approved 1 project workflow file");
}

function fakeService() {
	let requestNumber = 0;
	const agents = new Map<string, { presetId: string; latestPrompt: string }>();
	const issued: Array<{ name: string; presetId: string; prompt: string; kind: "spawn" | "send" }> = [];
	const waited: string[] = [];
	const delivered: string[] = [];
	let reportsInFlight = 0;
	let maximumConcurrentReports = 0;
	const presets = {
		entries: new Map([
			["review", { preset: { id: "review", description: "review", instructions: "review", thinking: "inherit" } }],
			["scout", { preset: { id: "scout", description: "scout", instructions: "scout", thinking: "inherit" } }],
		]),
		valid: new Map(),
	};
	const service = {
		presets,
		list: async () => {
			const snapshot = [...agents.entries()].map(([name, agent]) => ({ name, presetId: agent.presetId }));
			await new Promise((resolve) => setImmediate(resolve));
			return snapshot;
		},
		spawn: async (name: string, presetId: string, prompt: string) => {
			let spawnedName = name;
			for (let suffix = 2; agents.has(spawnedName); suffix++) spawnedName = `${name}-${suffix}`;
			issued.push({ name: spawnedName, presetId, prompt, kind: "spawn" });
			agents.set(spawnedName, { presetId, latestPrompt: prompt });
			return { name: spawnedName, conversationId: `conversation:${spawnedName}`, reporterTaskId: `task:${++requestNumber}` };
		},
		send: async (name: string, prompt: string) => {
			issued.push({ name, presetId: agents.get(name)!.presetId, prompt, kind: "send" });
			agents.get(name)!.latestPrompt = prompt;
			return { conversationId: `conversation:${name}`, reporterTaskId: `task:${++requestNumber}`, requestId: `request:${requestNumber}` };
		},
		waitForReport: async (request: { reporterTaskId: string }) => {
			waited.push(request.reporterTaskId);
			reportsInFlight++;
			maximumConcurrentReports = Math.max(maximumConcurrentReports, reportsInFlight);
			try {
				await new Promise((resolve) => setImmediate(resolve));
				const issuedCall = issued[Number(request.reporterTaskId.split(":")[1]) - 1]!;
				if (issuedCall.prompt === "ordinary failure") throw new Error("This agent request failed.");
				if (issuedCall.prompt === "ordinary no report") return undefined;
				if (issuedCall.prompt === "hard failure") {
					throw Object.assign(new Error("Faulted managed-agent reporter."), { code: "managed_agent_runtime_failure" });
				}
				return { id: `report:${request.reporterTaskId}`, agentName: issuedCall.name, text: `Report for ${issuedCall.prompt}`, traceContext: null, delivered: false };
			} finally {
				reportsInFlight--;
			}
		},
		markReportDelivered: async (reportId: string) => { delivered.push(reportId); },
	};
	return { service: service as unknown as AgentService, issued, waited, delivered, agents, maximumConcurrentReports: () => maximumConcurrentReports };
}

const hostFor = (service: AgentService) => {
	const releases: string[] = [];
	const host = {
		service,
		suppressReportDelivery: (name: string) => () => releases.push(name),
	};
	return { host, releases };
};

afterEach(async () => {
	await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
	if (priorAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = priorAgentDirectory;
});
priorAgentDirectory = process.env.PI_CODING_AGENT_DIR;

describe("blocking project workflow execution", () => {
	it("runs distinct named agents concurrently, reuses their presets, and returns request-scoped reports once", async () => {
		const projectDirectory = await temporaryDirectory();
		const agentDirectory = join(projectDirectory, "agent");
		const source = [
			"export default defineWorkflow({",
			"  name: 'review-both', description: 'Review two areas.',",
			"  async run(input, ctx) {",
			"    const [left, right] = await ctx.parallel([",
			"      () => ctx.agent(input.left, { name: 'left-agent', presetId: 'review' }),",
			"      () => ctx.agent(input.right, { name: 'right-agent', presetId: 'scout' }),",
			"    ]);",
			"    const again = await ctx.agent('follow up', { name: 'left-agent', presetId: 'review' });",
			"    return { left, right, again, input };",
			"  },",
			"});",
		].join("\n");
		await approveWorkflow(projectDirectory, agentDirectory, "review.js", source);
		const mock = fakeService();
		const { host, releases } = hostFor(mock.service);
		const outcome = await runProjectWorkflow({
			cwd: projectDirectory,
			agentDirectory,
			host,
			workflowName: "review-both",
			args: { left: "left task", right: "right task" },
		});

		expect(outcome).toEqual({
			workflowName: "review-both",
			result: {
				left: "Report for left task",
				right: "Report for right task",
				again: "Report for follow up",
				input: { left: "left task", right: "right task" },
			},
		});
		expect(mock.issued.map(({ name, presetId, kind }) => ({ name, presetId, kind }))).toEqual([
			{ name: "left-agent", presetId: "review", kind: "spawn" },
			{ name: "right-agent", presetId: "scout", kind: "spawn" },
			{ name: "left-agent", presetId: "review", kind: "send" },
		]);
		expect(mock.waited).toHaveLength(3);
		expect(mock.maximumConcurrentReports()).toBeGreaterThan(1);
		expect(mock.delivered).toHaveLength(3);
		expect(releases.sort()).toEqual(["left-agent", "right-agent"]);
	});

	it("rejects concurrent calls to one name and preset mismatches clearly", async () => {
		const projectDirectory = await temporaryDirectory();
		const agentDirectory = join(projectDirectory, "agent");
		const source = [
			"export default defineWorkflow({",
			"  name: 'same-name', description: 'No concurrent use.',",
			"  async run(_input, ctx) {",
			"    return ctx.parallel([",
			"      () => ctx.agent('first', { name: 'shared', presetId: 'review' }),",
			"      () => ctx.agent('second', { name: 'shared', presetId: 'review' }),",
			"    ]);",
			"  },",
			"});",
		].join("\n");
		await approveWorkflow(projectDirectory, agentDirectory, "same.js", source);
		const mock = fakeService();
		const outcome = await runProjectWorkflow({ cwd: projectDirectory, agentDirectory, host: hostFor(mock.service).host, workflowName: "same-name" });
		expect(outcome.result).toEqual(["Report for first", null]);
		expect(mock.issued.filter(({ name }) => name === "shared")).toHaveLength(1);

		const mismatchSource = [
			"export default defineWorkflow({",
			"  name: 'mismatch', description: 'Preset stays fixed.',",
			"  async run(_input, ctx) {",
			"    await ctx.agent('first', { name: 'worker', presetId: 'review' });",
			"    return ctx.agent('second', { name: 'worker', presetId: 'scout' });",
			"  },",
			"});",
		].join("\n");
		const workflowPath = join(projectDirectory, ".agents", "workflows", "same.js");
		await writeFile(workflowPath, mismatchSource, "utf8");
		const digest = createHash("sha256").update(mismatchSource).digest("hex");
		await writeFile(join(agentDirectory, "project-workflow-approvals.json"), JSON.stringify({
			version: 1,
			projects: { [projectDirectory]: { ".agents/workflows/same.js": digest } },
		}), "utf8");
		await expect(runProjectWorkflow({
			cwd: projectDirectory,
			agentDirectory,
			host: hostFor(fakeService().service).host,
			workflowName: "mismatch",
		})).rejects.toThrow(/already bound to preset "review".*not "scout"/);
	});

	it("reserves first-use agent names atomically across concurrent workflow runs", async () => {
		const projectDirectory = await temporaryDirectory();
		const agentDirectory = join(projectDirectory, "agent");
		const source = [
			"export default defineWorkflow({",
			"  name: 'first-use-race', description: 'Create a named agent once.',",
			"  run(_input, ctx) { return ctx.agent('shared task', { name: 'race-worker', presetId: 'review' }); },",
			"});",
		].join("\n");
		await approveWorkflow(projectDirectory, agentDirectory, "race.js", source);
		const mock = fakeService();
		const makeRun = () => runProjectWorkflow({
			cwd: projectDirectory,
			agentDirectory,
			host: hostFor(mock.service).host,
			workflowName: "first-use-race",
		});
		const outcomes = await Promise.all([makeRun(), makeRun()]);

		expect(outcomes.map(({ result }) => result)).toEqual(["Report for shared task", "Report for shared task"]);
		expect(mock.issued.filter(({ name, kind }) => name === "race-worker" && kind === "spawn")).toHaveLength(1);
		expect(mock.issued.filter(({ name, kind }) => name === "race-worker" && kind === "send")).toHaveLength(1);
		expect(mock.agents.has("race-worker-2")).toBe(false);
	});

	it("rejects an existing named agent whose stored preset does not match", async () => {
		const projectDirectory = await temporaryDirectory();
		const agentDirectory = join(projectDirectory, "agent");
		const source = [
			"export default defineWorkflow({",
			"  name: 'existing-mismatch', description: 'Existing agents keep their preset.',",
			"  run(_input, ctx) { return ctx.agent('continue', { name: 'existing-worker', presetId: 'review' }); },",
			"});",
		].join("\n");
		await approveWorkflow(projectDirectory, agentDirectory, "existing.js", source);
		const mock = fakeService();
		mock.agents.set("existing-worker", { presetId: "scout", latestPrompt: "previous work" });
		await expect(runProjectWorkflow({
			cwd: projectDirectory,
			agentDirectory,
			host: hostFor(mock.service).host,
			workflowName: "existing-mismatch",
		})).rejects.toThrow(/uses preset "scout", not requested preset "review"/);
		expect(mock.issued).toHaveLength(0);
	});

	it("maps ordinary per-agent errors to null, propagates hard runtime errors, and accepts no result", async () => {
		const projectDirectory = await temporaryDirectory();
		const agentDirectory = join(projectDirectory, "agent");
		const source = [
			"export default defineWorkflow({",
			"  name: 'ordinary-errors', description: 'Failures are local.',",
			"  async run(_input, ctx) {",
			"    const [failed, succeeded, noReport] = await ctx.parallel([",
			"      () => ctx.agent('ordinary failure', { name: 'failed', presetId: 'review' }),",
			"      () => ctx.agent('okay', { name: 'okay', presetId: 'review' }),",
			"      () => ctx.agent('ordinary no report', { name: 'no-report', presetId: 'review' }),",
			"    ]);",
			"    return { failed, succeeded, noReport };",
			"  },",
			"});",
		].join("\n");
		await approveWorkflow(projectDirectory, agentDirectory, "errors.js", source);
		const mock = fakeService();
		const result = await runProjectWorkflow({ cwd: projectDirectory, agentDirectory, host: hostFor(mock.service).host, workflowName: "ordinary-errors" });
		expect(result.result).toEqual({ failed: null, succeeded: "Report for okay", noReport: null });

		const hardSource = [
			"export default defineWorkflow({",
			"  name: 'hard-error', description: 'Runtime failures abort.',",
			"  async run(_input, ctx) {",
			"    return ctx.parallel([() => ctx.agent('hard failure', { name: 'hard', presetId: 'review' })]);",
			"  },",
			"});",
		].join("\n");
		await writeFile(join(projectDirectory, ".agents", "workflows", "errors.js"), hardSource, "utf8");
		const hardDigest = createHash("sha256").update(hardSource).digest("hex");
		await writeFile(join(agentDirectory, "project-workflow-approvals.json"), JSON.stringify({
			version: 1,
			projects: { [projectDirectory]: { ".agents/workflows/errors.js": hardDigest } },
		}), "utf8");
		const hardMock = fakeService();
		await expect(runProjectWorkflow({ cwd: projectDirectory, agentDirectory, host: hostFor(hardMock.service).host, workflowName: "hard-error" }))
			.rejects.toThrow("Faulted managed-agent reporter.");

		const noResultSource = "export default defineWorkflow({ name: 'no-result', description: 'No value.', run: () => undefined });";
		await writeFile(join(projectDirectory, ".agents", "workflows", "errors.js"), noResultSource, "utf8");
		const noResultDigest = createHash("sha256").update(noResultSource).digest("hex");
		await writeFile(join(agentDirectory, "project-workflow-approvals.json"), JSON.stringify({
			version: 1,
			projects: { [projectDirectory]: { ".agents/workflows/errors.js": noResultDigest } },
		}), "utf8");
		await expect(runProjectWorkflow({ cwd: projectDirectory, agentDirectory, host: hostFor(fakeService().service).host, workflowName: "no-result" }))
			.resolves.toEqual({ workflowName: "no-result", result: undefined });

		const invalidResultSource = "export default defineWorkflow({ name: 'invalid-result', description: 'Not JSON.', run: () => new Date() });";
		await writeFile(join(projectDirectory, ".agents", "workflows", "errors.js"), invalidResultSource, "utf8");
		const invalidDigest = createHash("sha256").update(invalidResultSource).digest("hex");
		await writeFile(join(agentDirectory, "project-workflow-approvals.json"), JSON.stringify({
			version: 1,
			projects: { [projectDirectory]: { ".agents/workflows/errors.js": invalidDigest } },
		}), "utf8");
		await expect(runProjectWorkflow({ cwd: projectDirectory, agentDirectory, host: hostFor(fakeService().service).host, workflowName: "invalid-result" }))
			.rejects.toThrow(/JSON-compatible/);
	});

	it("propagates invocation cancellation while waiting for an individual report", async () => {
		const projectDirectory = await temporaryDirectory();
		const agentDirectory = join(projectDirectory, "agent");
		await approveWorkflow(projectDirectory, agentDirectory, "cancel.js", [
			"export default defineWorkflow({",
			"  name: 'cancel-me', description: 'Wait until cancelled.',",
			"  run(_input, ctx) { return ctx.agent('wait', { name: 'cancelled-worker', presetId: 'review' }); },",
			"});",
		].join("\n"));
		const mock = fakeService();
		let signalWaiting!: () => void;
		const waiting = new Promise<void>((resolve) => { signalWaiting = resolve; });
		vi.spyOn(mock.service, "waitForReport").mockImplementation(async () => {
			signalWaiting();
			return new Promise(() => {});
		});
		const controller = new AbortController();
		const execution = runProjectWorkflow({
			cwd: projectDirectory,
			agentDirectory,
			host: hostFor(mock.service).host,
			workflowName: "cancel-me",
			signal: controller.signal,
		});
		await waiting;
		controller.abort(new DOMException("Cancelled by test.", "AbortError"));
		await expect(execution).rejects.toMatchObject({ name: "AbortError" });
	});

	it("requires exact current approval and parses blocking command arguments as JSON", async () => {
		expect(parseWorkflowRunArguments('"review a path" {"path":"src/file.ts"}')).toEqual({
			workflowName: "review a path",
			args: { path: "src/file.ts" },
		});
		expect(parseWorkflowRunArguments("review")).toEqual({ workflowName: "review", args: {} });
		expect(() => parseWorkflowRunArguments("review not-json")).toThrow(/valid JSON/);

		const projectDirectory = await temporaryDirectory();
		const agentDirectory = join(projectDirectory, "agent");
		await approveWorkflow(projectDirectory, agentDirectory, "one.js", "export default defineWorkflow({ name: 'one', description: 'One.', run: () => 1 });");
		await writeFile(join(projectDirectory, ".agents", "workflows", "new.js"), "export default defineWorkflow({ name: 'new', description: 'New.', run: () => 2 });", "utf8");
		await expect(runProjectWorkflow({
			cwd: projectDirectory,
			agentDirectory,
			host: hostFor(fakeService().service).host,
			workflowName: "one",
		})).rejects.toThrow(/need approval/);
	});
});
