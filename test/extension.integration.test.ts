import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import durableSubagents from "../src/index.ts";

const display = vi.hoisted(() => ({
	options: undefined as any,
	refresh: vi.fn(async (): Promise<void> => undefined),
	activity: vi.fn(async () => undefined),
	attach: vi.fn(async () => undefined),
	track: vi.fn(async () => undefined),
	close: vi.fn(async () => undefined),
	setLimit: vi.fn(async (_limit: number) => undefined),
}));
vi.mock("../src/herdr-monitor.ts", () => ({
	herdrApiFromEnvironment: () => ({ api: {}, currentPane: "main" }),
	HerdrAgentMonitor: class {
		constructor(options: any) { display.options = options; }
		applyActivity = display.activity;
		attachPersistedAgents = display.attach;
		trackAgent = display.track;
		refresh = display.refresh;
		setPaneLimit = display.setLimit;
		close = display.close;
	},
}));

const directories: string[] = [];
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
	if (priorHerdrEnv === undefined) delete process.env.HERDR_ENV;
	else process.env.HERDR_ENV = priorHerdrEnv;
	if (priorHerdrWorkspaceId === undefined) delete process.env.HERDR_WORKSPACE_ID;
	else process.env.HERDR_WORKSPACE_ID = priorHerdrWorkspaceId;
	if (priorAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = priorAgentDirectory;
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
			"    const [left, right] = await ctx.parallel([",
			"      () => ctx.agent(`Left: ${input.topic}`, { name: 'workflow-left', presetId: 'workflow-test' }),",
			"      () => ctx.agent(`Right: ${input.topic}`, { name: 'workflow-right', presetId: 'workflow-test' }),",
			"    ]);",
			"    return { topic: input.topic, left, right };",
			"  },",
			"});",
		].join("\n");
		await writeFile(join(workflowDirectory, "integration.js"), workflowSource, "utf8");
		const asyncWorkflowSource = [
			"export default defineWorkflow({",
			"  name: 'async-ui-progress', description: 'Exercise asynchronous UI-only progress.',",
			"  run(_input, ctx) { ctx.phase('prepare'); ctx.log('transient detail'); return { completed: true }; },",
			"});",
		].join("\n");
		await writeFile(join(workflowDirectory, "async.js"), asyncWorkflowSource, "utf8");
		const workflowDigest = createHash("sha256").update(workflowSource).digest("hex");
		const asyncWorkflowDigest = createHash("sha256").update(asyncWorkflowSource).digest("hex");
		await writeFile(join(agentDirectory, "project-workflow-approvals.json"), JSON.stringify({
			version: 1,
			projects: { [directory]: {
				".agents/workflows/integration.js": workflowDigest,
				".agents/workflows/async.js": asyncWorkflowDigest,
			} },
		}), "utf8");

		const faux = fauxProvider({
			tokensPerSecond: 100_000,
			models: [{ id: "faux-parent" }, { id: "faux-next" }],
		});
		faux.setResponses([fauxAssistantMessage("The delegated answer.")]);
		const providerModels = createModels();
		providerModels.setProvider(faux.provider);
		const model = faux.getModel() as Model<any>;
		const streamSimple = vi.spyOn(providerModels, "streamSimple");
		const modelRegistry = {
			getRegisteredProviderIds: () => [model.provider],
			getProvider: (id: string) => providerModels.getProvider(id),
			getAll: () => [...providerModels.getModels()],
			getAvailable: () => [...providerModels.getModels()],
			find: (provider: string, id: string) => providerModels.getModel(provider, id),
			getModelsOfType: (type: "chat" | "image" | "classifier", provider?: string) => providerModels.getModelsOfType(type, provider),
			getAvailableOfType: (type: "chat" | "image" | "classifier", provider?: string) => providerModels.getAvailableOfType(type, provider),
			getModelOfType: (type: "chat" | "image" | "classifier", provider: string, id: string) => providerModels.getModelOfType(type, provider, id),
			refresh: () => providerModels.refresh(),
			getProviderAuthStatus: () => ({ configured: true, source: "runtime" }),
			getProviderAuth: (provider: string) => providerModels.getAuth(provider),
			stream: (...args: Parameters<typeof providerModels.stream>) => providerModels.stream(...args),
			complete: (...args: Parameters<typeof providerModels.complete>) => providerModels.complete(...args),
			streamSimple: (...args: Parameters<typeof providerModels.streamSimple>) => providerModels.streamSimple(...args),
			generateImages: (...args: Parameters<typeof providerModels.generateImages>) => providerModels.generateImages(...args),
			classify: (...args: Parameters<typeof providerModels.classify>) => providerModels.classify(...args),
			hasConfiguredAuth: () => true,
		} as unknown as ModelRegistry;

		const entries: Array<{ type: string; customType?: string; details?: unknown }> = [];
		const messages: Array<{ message: unknown; options: unknown }> = [];
		const notifications: string[] = [];
		const commands = new Map<string, { handler(args: string, context: any): Promise<void>; getArgumentCompletions(prefix: string): Promise<any> | any }>();
		const tools = new Map<string, any>();
		const handlers = new Map<string, Array<(event: any, context: any) => Promise<void> | void>>();
		const setFooter = vi.fn();
		const ui = { notify: (message: string) => notifications.push(message), setFooter };
		const sessionManager = {
			getSessionFile: () => sessionFile,
			getEntries: () => [...entries],
			getCwd: () => process.cwd(),
		};
		let currentThinking = "off";
		const contextState = {
			ui,
			mode: "print",
			hasUI: false,
			cwd: directory,
			sessionManager,
			modelRegistry,
			model,
			thinkingLevel: currentThinking,
			isIdle: () => true,
			isProjectTrusted: () => true,
			signal: undefined,
			abort: () => undefined,
			hasPendingMessages: () => false,
			shutdown: () => undefined,
			getContextUsage: () => undefined,
			getSystemPrompt: () => "",
			waitForIdle: async () => undefined,
			getSystemPromptOptions: () => ({}),
		};
		const context = contextState as unknown as ExtensionContext;
		const commandContext = context as any;
		const pi = {
			registerCommand: (name: string, command: any) => commands.set(name, command),
			registerTool: (tool: any) => tools.set(tool.name, tool),
			on: (event: string, handler: (event: any, context: any) => Promise<void> | void) => {
				const registered = handlers.get(event) ?? [];
				registered.push(handler);
				handlers.set(event, registered);
				return () => undefined;
			},
			sendMessage: (message: any, options: any) => {
				messages.push({ message, options });
				entries.push({ type: "custom_message", customType: message.customType, details: message.details });
			},
			getThinkingLevel: () => currentThinking,
		} as unknown as ExtensionAPI;

		await durableSubagents(pi);
		await handlers.get("session_start")?.[0]?.({ type: "session_start", reason: "startup" }, context);
		expect(commands.has("agents")).toBe(true);
		expect(tools.has("durable_subagent")).toBe(true);
		const databaseDirectory = join(directory, "durable-subagents-extension");
		const databasePath = join(databaseDirectory, "transcript.durable.sqlite");
		expect(existsSync(databaseDirectory)).toBe(false);
		expect(existsSync(databasePath)).toBe(false);
		expect(display.attach).not.toHaveBeenCalled();
		await commands.get("agents")!.handler("help", commandContext);
		await commands.get("agents")!.handler("presets", commandContext);
		expect(existsSync(databaseDirectory)).toBe(false);
		expect(existsSync(databasePath)).toBe(false);
		expect(notifications.at(-1)).toContain("Packaged defaults missing: review, scout. Run /agents install");
		await commands.get("agents")!.handler("install", commandContext);
		expect(notifications.at(-1)).toContain("Installed packaged presets: review, scout. Run /reload before using the newly installed presets.");
		await commands.get("agents")!.handler("install", commandContext);
		expect(notifications.at(-1)).toContain("No new packaged presets installed.");
		expect(notifications.at(-1)).toContain("Skipped existing preset IDs without overwriting them: review, scout.");
		const tool = tools.get("durable_subagent")!;
		expect(tool.promptSnippet).toContain("acknowledgments, not results");
		expect(tool.description).toContain("list/status return state, usage, and message counts only—not report text");

		const toolResult = (await tool.execute(
			"tool-1",
			{ action: "spawn", name: "analyst", message: "Inspect the sample and summarize it." },
			undefined,
			undefined,
			context as ExtensionToolContext,
		)) as AgentToolResult;
		expect(existsSync(databasePath)).toBe(true);
		expect(display.options.paneLimit).toBe(3);
		expect(display.activity).toHaveBeenCalledOnce();
		expect(display.attach).toHaveBeenCalledOnce();
		// Display errors are visible but rate-limited independently of durable work.
		contextState.hasUI = true;
		display.options.onError(new Error("display unavailable"), "analyst");
		display.options.onError(new Error("display unavailable again"), "other");
		expect(notifications.filter((message) => message.includes("Managed-agent display failed"))).toHaveLength(1);
		const initialRefreshes = display.refresh.mock.calls.length;
		display.refresh.mockRejectedValueOnce(new Error("poll temporarily unavailable"));
		await vi.waitFor(() => expect(display.refresh.mock.calls.length).toBeGreaterThan(initialRefreshes + 1), { timeout: 3_000 });
		expect(notifications.filter((message) => message.includes("Managed-agent display failed"))).toHaveLength(1);
		expect(toolResult.content?.[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining("Started analyst asynchronously. This is an acknowledgment, not the result."),
		});

		const statusResult = (await tool.execute(
			"tool-status",
			{ action: "status", name: "analyst" },
			undefined,
			undefined,
			context as ExtensionToolContext,
		)) as AgentToolResult;
		expect(statusResult.content?.[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining("Status snapshot only—not the agent's report."),
		});

		const deadline = Date.now() + 5_000;
		while (messages.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
		expect(messages).toHaveLength(1);
		expect(messages[0]?.options).toEqual({ triggerTurn: true, deliverAs: "steer" });
		expect(messages[0]?.message).toMatchObject({
			customType: "durable-subagent-report",
			content: expect.stringContaining("The delegated answer."),
			details: { agentName: "analyst" },
		});

		await commands.get("agents")!.handler("list", commandContext);
		expect(notifications.join("\n")).toContain("analyst");
		await commands.get("agents")!.handler("status analyst", commandContext);
		expect(notifications.at(-1)).toContain("analyst — idle; unconfigured;");
		expect(await commands.get("agents")!.getArgumentCompletions("status ")).toEqual([
			{ value: "status analyst", label: "analyst" },
		]);

		contextState.mode = "tui";
		await commands.get("agents")!.handler("footer alwaysOn", commandContext);
		await vi.waitFor(() => expect(setFooter).toHaveBeenCalledWith(expect.any(Function)));
		expect(notifications.at(-1)).toContain("always on");
		await commands.get("agents")!.handler("footer activity", commandContext);
		expect(notifications.at(-1)).toContain("activity");

		const nextModel = providerModels.getModel(model.provider, "faux-next")!;
		contextState.model = nextModel;
		await handlers.get("model_select")?.[0]?.({ type: "model_select", model: nextModel }, context);
		currentThinking = "high";
		contextState.thinkingLevel = currentThinking;
		await handlers.get("thinking_level_select")?.[0]?.({ type: "thinking_level_select", level: currentThinking }, context);
		faux.appendResponses([fauxAssistantMessage("Follow-up on the updated model.")]);
		await commands.get("agents")!.handler("send analyst Continue using the inherited settings.", commandContext);
		const followUpDeadline = Date.now() + 5_000;
		while (messages.length < 2 && Date.now() < followUpDeadline) await new Promise((resolve) => setTimeout(resolve, 10));
		expect(messages).toHaveLength(2);
		expect(messages[1]?.message).toMatchObject({
			content: expect.stringContaining("Follow-up on the updated model."),
		});
		expect(streamSimple.mock.calls.some(([usedModel]) => usedModel.id === "faux-next")).toBe(true);

		faux.appendResponses([
			fauxAssistantMessage("The left workflow report."),
			fauxAssistantMessage("The right workflow report."),
			fauxAssistantMessage("The reused left workflow report."),
			fauxAssistantMessage("The reused right workflow report."),
		]);
		await commands.get("workflows")!.handler('run workflow-integration {"topic":"blocking command"}', commandContext);
		expect(notifications.at(-1)).toContain('"topic":"blocking command"');
		expect(notifications.at(-1)).toContain("The left workflow report.");
		expect(notifications.at(-1)).toContain("The right workflow report.");
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(messages).toHaveLength(2);
		const workflowTool = tools.get("project_workflow")!;
		const workflowToolResult = await workflowTool.execute(
			"workflow-tool-1",
			{ action: "run", name: "workflow-integration", args: { topic: "main-agent tool" } },
			undefined,
			undefined,
			context as ExtensionToolContext,
		) as AgentToolResult;
		expect(workflowToolResult.content?.[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining("The reused left workflow report."),
		});
		expect(workflowToolResult.details).toMatchObject({ workflowName: "workflow-integration", completed: true, hasResult: true });
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(messages).toHaveLength(2);

		const asyncMessageCount = messages.length;
		await commands.get("workflows")!.handler("start async-ui-progress", commandContext);
		const startNotice = notifications.at(-1)!;
		const runId = startNotice.match(/run ID: ([0-9a-f-]+)/i)?.[1];
		expect(runId).toBeDefined();
		expect(startNotice).toContain("Use /workflows status");
		const asyncDeadline = Date.now() + 5_000;
		while (messages.length === asyncMessageCount && Date.now() < asyncDeadline) await new Promise((resolve) => setTimeout(resolve, 10));
		expect(messages).toHaveLength(asyncMessageCount + 1);
		expect(messages[asyncMessageCount]?.message).toMatchObject({
			customType: "project-workflow-result",
			details: { runId, workflowName: "async-ui-progress" },
			content: expect.stringContaining('{"completed":true}'),
		});
		expect(notifications.join("\n")).toContain("prepare");
		expect(notifications.join("\n")).toContain("transient detail");
		expect(JSON.stringify(entries)).not.toContain("transient detail");
		await commands.get("workflows")!.handler(`status ${runId}`, commandContext);
		expect(notifications.at(-1)).toContain("Completed");
		await handlers.get("session_shutdown")?.[0]?.({ type: "session_shutdown", reason: "quit" }, context);
		await handlers.get("session_start")?.[0]?.({ type: "session_start", reason: "resume" }, context);
		expect(existsSync(databasePath)).toBe(true);
		expect(display.attach).toHaveBeenCalledTimes(2);
		await commands.get("workflows")!.handler(`status ${runId}`, commandContext);
		expect(notifications.at(-1)).toContain("Completed");
		expect(messages).toHaveLength(asyncMessageCount + 1);
		await commands.get("agents")!.handler("list", commandContext);
		expect(notifications.at(-1)).toContain("analyst");
		faux.appendResponses([fauxAssistantMessage("Recovered after reopening the existing sidecar.")]);
		await commands.get("agents")!.handler("send analyst Continue after resuming.", commandContext);
		const resumedDeadline = Date.now() + 5_000;
		while (messages.length < asyncMessageCount + 2 && Date.now() < resumedDeadline) await new Promise((resolve) => setTimeout(resolve, 10));
		expect(messages).toHaveLength(asyncMessageCount + 2);
		expect(messages.at(-1)?.message).toMatchObject({
			content: expect.stringContaining("Recovered after reopening the existing sidecar."),
		});
		// Even a stale UI throwing while a display close fails must not poison
		// runtime shutdown (Durable and telemetry still need their cleanup).
		display.close.mockRejectedValueOnce(new Error("display close unavailable"));
		const originalNotify = ui.notify;
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
		ui.notify = () => { throw new Error("UI detached"); };
		try {
			await expect(handlers.get("session_shutdown")?.[0]?.({ type: "session_shutdown", reason: "quit" }, context)).resolves.toBeUndefined();
			expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("display close unavailable"));
		} finally {
			ui.notify = originalNotify;
			consoleError.mockRestore();
		}
		expect(display.close).toHaveBeenCalledTimes(2);
		const refreshCount = display.refresh.mock.calls.length;
		await new Promise((resolve) => setTimeout(resolve, 1_100));
		expect(display.refresh).toHaveBeenCalledTimes(refreshCount);
	});
});
