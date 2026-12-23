import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { DurableSubagentsContext, DurableSubagentsPi, DurableSubagentsTool } from "../src/index.ts";
import { AgentFooterController } from "../src/footer.ts";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import durableSubagents from "../src/index.ts";

const directories: Array<string> = [];
let priorHerdrEnv: string | undefined;
let priorHerdrWorkspaceId: string | undefined;
let priorAgentDirectory: string | undefined;

beforeEach(() => {
	priorHerdrEnv = process.env.HERDR_ENV;
	priorHerdrWorkspaceId = process.env.HERDR_WORKSPACE_ID;
	priorAgentDirectory = process.env.PI_CODING_AGENT_DIR;
	delete process.env.HERDR_ENV;
	delete process.env.HERDR_WORKSPACE_ID;
	delete process.env.PI_CODING_AGENT_DIR;
});

afterEach(async () => {
	await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));

	if (priorHerdrEnv === undefined) {delete process.env.HERDR_ENV;}
	else {process.env.HERDR_ENV = priorHerdrEnv;}

	if (priorHerdrWorkspaceId === undefined) {delete process.env.HERDR_WORKSPACE_ID;}
	else {process.env.HERDR_WORKSPACE_ID = priorHerdrWorkspaceId;}

	if (priorAgentDirectory === undefined) {delete process.env.PI_CODING_AGENT_DIR;}
	else {process.env.PI_CODING_AGENT_DIR = priorAgentDirectory;}
});

describe("Pi extension integration", () => {
	it("registers the command and model tool against one persistent runtime and delivers a custom report", async () => {
		const directory = await mkdtemp(join(tmpdir(), "pi-durable-subagents-extension-"));
		directories.push(directory);
		const sessionFile = join(directory, "transcript.jsonl");
		await writeFile(sessionFile, "", "utf8");
		const agentDirectory = join(directory, "user-agent");
		process.env.PI_CODING_AGENT_DIR = agentDirectory;
		const workflowDirectory = join(directory, ".agents", "workflows");
		await mkdir(workflowDirectory, { recursive: true });
		await mkdir(join(agentDirectory, "agents"), { recursive: true });
		await writeFile(join(agentDirectory, "agents", "workflow-test.md"), [
			"---",
			"name: workflow-test",
			"description: Integration-test workflow preset.",
			"effort: inherit",
			"---",
			"Return a short useful report.",
		].join("\n"), "utf8");

		const workflowSource = [
			"export default defineWorkflow({",
			"  name: 'workflow-integration', description: 'Exercise blocking workflow runs.',",
			"  async run(input, ctx) {",
			"    ctx.phase('Collecting reports');",
			"    ctx.log('Dispatching two private reviewers');",
			"    if (input.topic === 'main-agent tool') { await new Promise(resolve => setTimeout(resolve, 450)); }",
			"    const [left, right] = await ctx.parallel([",
			"      () => ctx.agent(`Left: ${input.topic}`, { presetId: 'workflow-test', label: 'analyst' }),",
			"      () => ctx.agent(`Right: ${input.topic}`, { presetId: 'workflow-test', label: 'workflow-right' }),",
			"    ]);",
			"    return { topic: input.topic, left, right };",
			"  },",
			"});",
		].join("\n");

		await writeFile(join(workflowDirectory, "integration.js"), workflowSource, "utf8");
		await writeFile(join(agentDirectory, "project-workflow-trust.json"), JSON.stringify({
			version: 1,
			projects: { [directory]: "trusted" },
		}), "utf8");

		const faux = fauxProvider({
			tokensPerSecond: 100_000,
			models: [{ id: "faux-parent" }, { id: "faux-next" }],
		});

		faux.setResponses([fauxAssistantMessage("The delegated answer.")]);
		const providerModels = createModels();
		providerModels.setProvider(faux.provider);
		const model = faux.getModel();
		const streamSimple = vi.spyOn(providerModels, "streamSimple");

		const runtime = await ModelRuntime.create({ refreshOnCreate: false, modelsPath: null });
		const modelRegistry = new ModelRegistry(runtime);
		modelRegistry.registerProvider(faux.provider);
		vi.spyOn(modelRegistry, "find").mockImplementation((provider: string, id: string) =>
			providerModels.getModel(provider, id));
		vi.spyOn(modelRegistry, "streamSimple").mockImplementation((selectedModel, context, options) =>
			providerModels.streamSimple(selectedModel, context, options));
		vi.spyOn(modelRegistry, "hasConfiguredAuth").mockReturnValue(true);


		const messages: Array<{ message: unknown; options: unknown }> = [];
		const notifications: Array<string> = [];
		const commands = new Map<string, { description?: string; getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string }> | null | Promise<Array<{ value: string; label: string }> | null>; handler(args: string, context: DurableSubagentsContext): Promise<void> }>();
		const tools = new Map<string, DurableSubagentsTool>();
		const handlers = new Map<string, Array<Parameters<DurableSubagentsPi["on"]>[1]>>();
		const setFooter = vi.fn();
		const setStatus = vi.fn();
		const ui = { notify: (message: string) => { notifications.push(message); }, setFooter, setStatus };

		const sessionManager = SessionManager.open(sessionFile, undefined, process.cwd());
		const appendUsage = vi.spyOn(sessionManager, "appendUsage");

		let currentThinking: NonNullable<DurableSubagentsContext["thinkingLevel"]> = "off";

		const contextState: DurableSubagentsContext & { mode: "print" | "tui" } = {
			ui,
			mode: "print",
			hasUI: false,
			cwd: directory,
			sessionManager,
			modelRegistry,
			model,
			thinkingLevel: currentThinking,
			getContextUsage: () => undefined,
		};

		const context = contextState;
		const commandContext = context;

		const pi: DurableSubagentsPi = {
			registerCommand: (name, command) => { commands.set(name, command); },
			registerTool: (tool) => { tools.set(tool.name, tool); },
			on: (event, handler) => {
				const registered = handlers.get(event) ?? [];
				registered.push(handler);
				handlers.set(event, registered);

				return () => undefined;
			},
			sendMessage: (message, options) => {
				messages.push({ message, options });
				sessionManager.appendCustomMessageEntry(message.customType ?? "", message.content, message.display !== false, message.details);
			},
			getThinkingLevel: () => currentThinking,
		};

		await durableSubagents(pi);
		await handlers.get("session_start")?.[0]?.({ type: "session_start", reason: "startup" }, context);
		expect(commands.has("agents")).toBe(true);
		expect(commands.has("workflows")).toBe(false);
		expect(tools.has("durable_subagent")).toBe(true);
		expect(tools.has("agent_workflow")).toBe(true);
		expect(tools.has("project_workflow")).toBe(false);
		const databaseDirectory = join(directory, "durable-subagents-extension");
		const databasePath = join(databaseDirectory, "transcript.durable.sqlite");
		expect(existsSync(databaseDirectory)).toBe(false);
		expect(existsSync(databasePath)).toBe(false);
		await commands.get("agents")!.handler("help", commandContext);
		await commands.get("agents")!.handler("presets", commandContext);
		expect(notifications.at(-1)).toContain("Packaged defaults missing: researcher, review, scout. Run /agents install");
		await commands.get("agents")!.handler("usage", commandContext);
		expect(notifications.at(-1)).toContain("No model-response usage found");
		expect(existsSync(databaseDirectory)).toBe(false);
		expect(existsSync(databasePath)).toBe(false);
		await commands.get("agents")!.handler("install", commandContext);
		expect(notifications.at(-1)).toContain("Installed packaged presets: researcher, review, scout. Run /reload before using the installed or updated presets.");
		expect(notifications.at(-1)).toContain("Installed packaged workflows: repo-tour, web-research.");
		await commands.get("agents")!.handler("install", commandContext);
		expect(notifications.at(-1)).toContain("No new packaged presets installed.");
		expect(notifications.at(-1)).toContain("Updated packaged presets: researcher.");
		expect(notifications.at(-1)).toContain("Skipped existing preset IDs without overwriting them: review, scout.");
		expect(notifications.at(-1)).toContain("No new packaged workflows installed.");
		expect(notifications.at(-1)).toContain("Updated packaged workflows: repo-tour, web-research.");
		const tool = tools.get("durable_subagent")!;
		expect(tool.promptSnippet).toContain("acknowledgments, not results");
		expect(tool.description).toContain("list/status return state, usage, and message counts only—not report text");

		const toolResult = await tool.execute(
			"tool-1",
			{ action: "spawn", name: "analyst", message: "Inspect the sample and summarize it." },
			undefined,
			undefined,
			context,
		);

		expect(existsSync(databasePath)).toBe(true);
		expect(toolResult.content?.[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining("Started analyst asynchronously. This is an acknowledgment, not the result."),
		});

		const statusResult = await tool.execute(
			"tool-status",
			{ action: "status", name: "analyst" },
			undefined,
			undefined,
			context,
		);

		expect(statusResult.content?.[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining("Status snapshot only—not the agent's report."),
		});

		const deadline = Date.now() + 5000;

		while (messages.length === 0 && Date.now() < deadline) {await new Promise<void>((resolve) => { setTimeout(resolve, 10); });}

		expect(messages).toHaveLength(1);
		expect(messages[0]?.options).toEqual({ triggerTurn: true, deliverAs: "steer" });
		expect(messages[0]?.message).toMatchObject({
			customType: "durable-subagent-report",
			content: expect.stringContaining("The delegated answer."),
			details: { agentName: "analyst" },
		});
		expect(appendUsage).toHaveBeenCalledTimes(1);
		expect(appendUsage.mock.calls[0]?.slice(0, 3)).toEqual(["durable_subagent", "faux", "faux-parent"]);
		expect(appendUsage.mock.calls[0]?.[4]).toMatch(/^agent=analyst; source=/);
		expect(sessionManager.getEntries().filter((entry) => entry.type === "usage")).toHaveLength(1);
		await commands.get("agents")!.handler("usage", commandContext);
		expect(notifications.at(-1)).toContain("AGENT ANALYST ·");
		expect(notifications.at(-1)).toContain("faux/faux-parent");

		await commands.get("agents")!.handler("list", commandContext);
		expect(notifications.join("\n")).toContain("analyst");
		await commands.get("agents")!.handler("status analyst", commandContext);
		expect(notifications.at(-1)).toContain("analyst — idle; unconfigured;");
		expect(await commands.get("agents")?.getArgumentCompletions?.("status ")).toEqual([
			{ value: "status analyst", label: "analyst" },
		]);

		contextState.mode = "tui";
		contextState.hasUI = true;
		await commands.get("agents")!.handler("footer alwaysOn", commandContext);
		await vi.waitFor(() => expect(setFooter).toHaveBeenCalledWith(expect.any(Function)));
		expect(notifications.at(-1)).toContain("always on");
		await commands.get("agents")!.handler("footer activity", commandContext);
		expect(notifications.at(-1)).toContain("activity");
		await commands.get("agents")!.handler("footer alwaysOn", commandContext);
		expect(notifications.at(-1)).toContain("always on");

		const nextModel = providerModels.getModel(model.provider, "faux-next")!;
		contextState.model = nextModel;
		await handlers.get("model_select")?.[0]?.({ type: "model_select", model: nextModel }, context);
		currentThinking = "high";
		contextState.thinkingLevel = currentThinking;
		await handlers.get("thinking_level_select")?.[0]?.({ type: "thinking_level_select", level: currentThinking }, context);
		faux.appendResponses([fauxAssistantMessage("Follow-up on the updated model.")]);
		await commands.get("agents")!.handler("send analyst Continue using the inherited settings.", commandContext);
		const followUpDeadline = Date.now() + 5000;

		while (messages.length < 2 && Date.now() < followUpDeadline) {await new Promise<void>((resolve) => { setTimeout(resolve, 10); });}

		expect(messages).toHaveLength(2);
		expect(messages[1]?.message).toMatchObject({
			content: expect.stringContaining("Follow-up on the updated model."),
		});
		expect(streamSimple.mock.calls.some(([usedModel]) => usedModel.id === "faux-next")).toBe(true);
		expect(appendUsage).toHaveBeenCalledTimes(2);
		expect(appendUsage.mock.calls[1]?.slice(0, 3)).toEqual(["durable_subagent", "faux", "faux-next"]);
		expect(appendUsage.mock.calls[1]?.[4]).toMatch(/^agent=analyst; source=/);
		expect(sessionManager.getEntries().filter((entry) => entry.type === "usage")).toHaveLength(2);

		const usageUpdated = vi.spyOn(AgentFooterController.prototype, "sessionUsageUpdated");
		const workflowFooterEvents = vi.spyOn(AgentFooterController.prototype, "workflowEvent");

		try {
			faux.appendResponses([
				fauxAssistantMessage("The left workflow report."),
				fauxAssistantMessage("The right workflow report."),
				fauxAssistantMessage("The reused left workflow report."),
				fauxAssistantMessage("The reused right workflow report."),
			]);
			setStatus.mockClear();
			await commands.get("agents")!.handler('workflows run\tworkflow-integration {"topic":"blocking command"}', commandContext);
			expect(setStatus).not.toHaveBeenCalled();
			expect(workflowFooterEvents.mock.calls.some(([event]) => event.type === "phase")).toBe(true);
			expect(workflowFooterEvents.mock.calls.some(([event]) => event.type === "log")).toBe(true);
			expect(notifications).toContain('Workflow "workflow-integration" started; progress is shown in the footer.');
			expect(notifications.at(-1)).toContain('"topic":"blocking command"');
			expect(notifications.at(-1)).toContain("The left workflow report.");
			expect(notifications.at(-1)).toContain("The right workflow report.");
			const firstWorkflowUsageDeadline = Date.now() + 5000;

			while (sessionManager.getEntries().filter((entry) => entry.type === "usage").length < 4 && Date.now() < firstWorkflowUsageDeadline) {
				await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
			}

			expect(sessionManager.getEntries().filter((entry) => entry.type === "usage")).toHaveLength(4);
			expect(usageUpdated).toHaveBeenCalled();
		} finally {
			usageUpdated.mockRestore();
			workflowFooterEvents.mockRestore();
		}

		await commands.get("agents")!.handler("usage", commandContext);
		expect(notifications.at(-1)).toContain("WORKFLOW-PRIVATE AGENTS · 2 responses");
		expect(notifications.at(-1)).toContain("faux/faux-parent");
		await commands.get("agents")!.handler("stats", commandContext);
		expect(notifications.at(-1)).toContain("Workflow-private — $");
		await new Promise<void>((resolve) => { setTimeout(resolve, 200); });
		expect(messages).toHaveLength(2);

		const workflowTool = tools.get("agent_workflow")!;

		const workflowHelpResult = await workflowTool.execute(
			"workflow-tool-help",
			{ action: "help" },
			undefined,
			undefined,
			context,
		);

		expect(workflowHelpResult.content?.[0]?.text).toContain("workflows.md");
		expect(workflowHelpResult.details).toMatchObject({ helpPath: expect.stringContaining("workflows.md") });

		const workflowProgress: Array<unknown> = [];
		const toolFooterEvents = vi.spyOn(AgentFooterController.prototype, "workflowEvent");

		const workflowToolResult = await workflowTool.execute(
			"workflow-tool-1",
			{ action: "run", name: "workflow-integration", args: { topic: "main-agent tool" } },
			undefined,
			(update) => { workflowProgress.push(update); },
			context,
		);

		expect(workflowProgress.length).toBeGreaterThanOrEqual(3);
		expect(toolFooterEvents.mock.calls.some(([event]) => event.type === "phase")).toBe(true);
		toolFooterEvents.mockRestore();
		expect(workflowToolResult.content?.[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining("The reused left workflow report."),
		});
		expect(workflowToolResult.details).toMatchObject({ workflowName: "workflow-integration", completed: true, hasResult: true });
		const secondWorkflowUsageDeadline = Date.now() + 5000;

		while (sessionManager.getEntries().filter((entry) => entry.type === "usage").length < 6 && Date.now() < secondWorkflowUsageDeadline) {
			await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
		}

		expect(sessionManager.getEntries().filter((entry) => entry.type === "usage")).toHaveLength(6);
		await new Promise<void>((resolve) => { setTimeout(resolve, 200); });
		expect(messages).toHaveLength(2);
		await commands.get("agents")!.handler("list", commandContext);
		expect(notifications.at(-1)).toContain("analyst");
		expect(notifications.at(-1)).not.toContain("workflow-right");
		await commands.get("agents")!.handler("status analyst", commandContext);
		expect(notifications.at(-1)).toContain("messages in/out 2/2");

		await handlers.get("session_shutdown")?.[0]?.({ type: "session_shutdown", reason: "quit" }, context);
		await handlers.get("session_start")?.[0]?.({ type: "session_start", reason: "resume" }, context);
		expect(existsSync(databasePath)).toBe(true);
		const resumedUsageDeadline = Date.now() + 5000;

		while (sessionManager.getEntries().filter((entry) => entry.type === "usage").length < 6 && Date.now() < resumedUsageDeadline) {
			await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
		}

		expect(sessionManager.getEntries().filter((entry) => entry.type === "usage")).toHaveLength(6);
		await commands.get("agents")!.handler("list", commandContext);
		expect(notifications.at(-1)).toContain("analyst");
		expect(notifications.at(-1)).not.toContain("workflow-right");
		await commands.get("agents")!.handler("stats", commandContext);
		expect(notifications.at(-1)).toContain("Workflow-private — $");
		await commands.get("agents")!.handler("usage", commandContext);
		expect(notifications.at(-1)).toContain("WORKFLOW-PRIVATE AGENTS · 4 responses");
		faux.appendResponses([fauxAssistantMessage("Recovered after reopening the existing sidecar.")]);
		await commands.get("agents")!.handler("send analyst Continue after resuming.", commandContext);
		const resumedDeadline = Date.now() + 5000;

		while (messages.length < 3 && Date.now() < resumedDeadline) {await new Promise<void>((resolve) => { setTimeout(resolve, 10); });}

		expect(messages).toHaveLength(3);
		expect(messages[2]?.message).toMatchObject({
			content: expect.stringContaining("Recovered after reopening the existing sidecar."),
		});
		const resumedUsageNotes = appendUsage.mock.calls.map(([, , , , note]) => note);
		expect(appendUsage).toHaveBeenCalledTimes(7);
		expect(new Set(resumedUsageNotes).size).toBe(7);
		expect(resumedUsageNotes.filter((note) => note?.startsWith("category=workflow-private; source="))).toHaveLength(4);
		// Even a stale UI throwing while shutdown runs must not poison
		// runtime shutdown (Durable and telemetry still need their cleanup).
		const originalNotify = ui.notify;
		const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		ui.notify = () => { throw new Error("UI detached"); };

		try {
			await expect(handlers.get("session_shutdown")?.[0]?.({ type: "session_shutdown", reason: "quit" }, context)).resolves.toBeUndefined();
		} finally {
			ui.notify = originalNotify;
			stderrWrite.mockRestore();
		}
	}, 30_000);
});
