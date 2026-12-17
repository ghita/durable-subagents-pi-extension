import type { ModelRegistry, Skill } from "@earendil-works/pi-coding-agent";
import { readFile } from "node:fs/promises";
import { ToolResultEntry } from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord/json";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { createPiModelBridge } from "./model-bridge.ts";
import type { AgentChange, Conversation, ConversationId, Cursor, Harness, ModelRef, ToolRegistration } from '@earendil-works/pi-durable';
import { CodingTools } from "@earendil-works/pi-durable/tools";
import type { Extension } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ManagedAgentService, orderStatsRows } from '@ghita-m/pi-durable-subagents';
import type { AgentFooterSummary as RuntimeAgentFooterSummary, AgentSummary as RuntimeAgentSummary, ManagedAgentActivitySummary, ManagedAgentRequest, ManagedReportRecord, MessageResult, PrivateAgentRequest, SpawnResult, StatsRow, UsageTotals } from '@ghita-m/pi-durable-subagents';
import { getPresetOrFallback } from './presets.ts';
import type { AgentPreset, PresetCatalog } from './presets.ts';
import { PiManagedAgentsDoc, SubagentsDoc } from './agent-state.ts';
import type { PiManagedAgentMetadata, PiManagedAgentsState } from './agent-state.ts';
import { validateAgentName } from "./names.ts";
import { collectManagedModelUsage } from "./usage-accounting.ts";
import type { ManagedModelUsage } from "./usage-accounting.ts";

export interface AgentSummary extends RuntimeAgentSummary { presetId: string | null }

export interface AgentFooterSummary extends RuntimeAgentFooterSummary { presetId: string | null }

export type { ManagedAgentActivitySummary, MessageResult, SpawnResult, StatsRow, UsageTotals };

export { aggregateUsage, orderStatsRows } from "@ghita-m/pi-durable-subagents";

export interface HerdrTarget { tabId: string; paneId: string }

export type HerdrDisplayAgent = ManagedAgentActivitySummary;

export interface AgentServiceOptions {
	harness: Harness;
	root: Conversation;
	cwd: string;
	presets: PresetCatalog;
	modelRegistry: ModelRegistry;
	parentModel: ModelRef;
	parentThinking: ModelThinkingLevel;
	telemetry?: ConstructorParameters<typeof ManagedAgentService>[0]["telemetry"];
	codemodeExtension?: Extension;
	publicToolsExtension?: Extension;
	skills?: ReadonlyArray<Skill>;
}

const WebSearchDetailsSchema = Type.Object({
	query: Type.String(),
	results: Type.Array(Type.Object({ title: Type.String(), url: Type.String(), content: Type.String() })),
});

const CODING_TOOL_NAMES = ["read", "write", "edit", "bash"] as const;
const CODING_TOOL_NAME_SET: ReadonlySet<string> = new Set(CODING_TOOL_NAMES);

interface SelectedToolSet {
	tools: Array<ToolRegistration>;
	extensions: Array<Extension>;
}

function selectedTools(names: ReadonlyArray<string>, publicToolsExtension: Extension | undefined): SelectedToolSet {
	const codingByName = new Map((CodingTools.tools ?? []).map((tool) => [tool.name, tool]));
	const publicByName = new Map((publicToolsExtension?.tools ?? []).map((tool) => [tool.name, tool]));
	const tools: Array<ToolRegistration> = [];
	const extensions: Array<Extension> = [];

	for (const name of names) {
		if (CODING_TOOL_NAME_SET.has(name)) {
			const tool = codingByName.get(name);

			if (tool === undefined) {throw new Error(`Durable coding tool "${name}" is unavailable.`);}

			tools.push(tool);

			if (!extensions.includes(CodingTools)) {extensions.push(CodingTools);}

			continue;
		}

		const tool = publicByName.get(name);

		if (tool === undefined || publicToolsExtension === undefined) {throw new Error(`Durable tool "${name}" is unavailable in this runtime.`);}

		tools.push(tool);

		if (!extensions.includes(publicToolsExtension)) {extensions.push(publicToolsExtension);}
	}

	return { tools, extensions };
}

function skillInstructions(preset: AgentPreset, availableSkills: ReadonlyArray<Skill>): Promise<string> {
	const selected = preset.skills ?? [];

	if (selected.length === 0) {return Promise.resolve(preset.instructions);}

	const byName = new Map(availableSkills.map((skill) => [skill.name, skill]));

	return Promise.all(selected.map(async (name) => {
		const skill = byName.get(name);

		if (skill === undefined) {throw new Error(`Preset "${preset.id}" requires Pi skill "${name}", which is unavailable.`);}

		const source = await readFile(skill.filePath, "utf8");
		const instructions = source.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();

		return `<skill name="${name}" base_directory="${skill.baseDir}">\n${instructions}\n</skill>`;
	})).then((blocks) => `${preset.instructions}\n\nPreloaded Pi skill instructions:\n${blocks.join("\n\n")}`);
}

function validateModelReference(registry: ModelRegistry, model: ModelRef, source: string): void {
	const resolved = registry.find(model.provider, model.modelId);

	if (resolved === undefined) {throw new Error(`${source} model "${model.provider}/${model.modelId}" is not present in Pi's model registry.`);}

	if (!registry.hasConfiguredAuth(resolved)) {throw new Error(`${source} model "${model.provider}/${model.modelId}" is unavailable with Pi's configured provider authentication.`);}
}

interface PresetSelection {
	preset?: AgentPreset;
	presetId: string | null;
	baseName: string;
}

function choosePreset(catalog: PresetCatalog, requestedName: string | undefined, requestedPresetId: string | undefined): PresetSelection {
	const explicitPresetId = requestedPresetId === "" ? undefined : requestedPresetId;

	if (explicitPresetId !== undefined && !catalog.entries.has(explicitPresetId)) {throw new Error(`Preset "${explicitPresetId}" was not found.`);}

	const selectedId = explicitPresetId ?? (requestedName !== undefined && catalog.entries.has(requestedName) ? requestedName : undefined);
	const preset = getPresetOrFallback(catalog, selectedId);
	const baseName = requestedName ?? selectedId;

	if (baseName === undefined) {throw new Error("Spawn needs a meaningful name, or a preset ID to use as its name.");}

	return { preset, presetId: preset?.id ?? null, baseName: validateAgentName(baseName) };
}

function ensurePiState(state: PiManagedAgentsState): PiManagedAgentsState {
	state.agents ??= {};

	return state;
}

function blankMetadata(presetId: string | null = null, inheritModel = true, inheritThinking = true): PiManagedAgentMetadata {
	return { presetId, inheritModel, inheritThinking, herdrTarget: null, herdrOutputVersion: null, herdrDisplayedWorkKey: null, herdrDisplayedProjection: null };
}

/** Pi-only preset adaptation and Herdr observer state around the reusable managed-agent service. */
export class AgentService {
	readonly harness: Harness;
	readonly root: Conversation;
	readonly cwd: string;
	readonly presets: PresetCatalog;
	readonly #modelRegistry: ModelRegistry;
	#parentModel: ModelRef;
	#parentThinking: ModelThinkingLevel;
	readonly #codemodeExtension?: Extension;
	readonly #publicToolsExtension?: Extension;
	readonly #skills: ReadonlyArray<Skill>;
	readonly #runtime: ManagedAgentService;

	constructor(options: AgentServiceOptions) {
		this.harness = options.harness; this.root = options.root; this.cwd = options.cwd;
		this.presets = options.presets; this.#modelRegistry = options.modelRegistry;
		this.#parentModel = options.parentModel; this.#parentThinking = options.parentThinking;
		this.#codemodeExtension = options.codemodeExtension;
		this.#publicToolsExtension = options.publicToolsExtension;
		this.#skills = options.skills ?? [];
		this.#runtime = new ManagedAgentService({ harness: options.harness, root: options.root, cwd: options.cwd,
			models: createPiModelBridge(options.modelRegistry), telemetry: options.telemetry });
	}

	async initialize(): Promise<void> {
		await this.root.commit(async (tx) => { await tx.doc(PiManagedAgentsDoc, this.root.id); }, BACKGROUND_CONTEXT);
		// Durable.root() returns an existing root without applying the supplied open-time agent config.
		// Reconcile it and inherited children on every Pi runtime reopen, not only after a later model event.
		await this.updateInherited(this.#parentModel, this.#parentThinking);
	}

	async #piState(): Promise<PiManagedAgentsState> {
		const snapshot = await this.harness.snapshot(PiManagedAgentsDoc, this.root.id, BACKGROUND_CONTEXT);

		return { agents: { ...(snapshot?.agents ?? {}) }, herdrPaneCreationPending: snapshot?.herdrPaneCreationPending ?? false };
	}
	async #setMetadata(name: string, update: (metadata: PiManagedAgentMetadata) => void): Promise<void> {
		await this.root.commit(async (tx) => {
			const runtime = await tx.doc(SubagentsDoc, this.root.id);

			if (!Object.hasOwn(runtime.agents, name)) {throw new Error(`No managed agent named "${name}".`);}

			const state = ensurePiState(await tx.doc(PiManagedAgentsDoc, this.root.id));
			const metadata = state.agents[name] ?? blankMetadata();
			update(metadata); state.agents[name] = metadata;
		}, BACKGROUND_CONTEXT);
	}

	async spawn(requestedName: string | undefined, requestedPresetId: string | undefined, message: string): Promise<SpawnResult> {
		const selected = choosePreset(this.presets, requestedName, requestedPresetId);

		return this.#spawnSelected(selected, message);
	}

	/** Spawn one private child that has no ordinary managed-agent name or lookup entry. */
	async spawnPrivate(presetId: string, message: string): Promise<PrivateAgentRequest> {
		const entry = this.presets.entries.get(presetId);

		if (entry === undefined || entry.preset === undefined) {
			throw Object.assign(new TypeError(entry?.error === undefined
				? `Preset "${presetId}" was not found.`
				: `Preset "${presetId}" is invalid: ${entry.error}`), { code: "workflow_invalid_arguments" });
		}

		const selected = choosePreset(this.presets, undefined, presetId);
		const config = await this.#agentConfiguration(selected.preset);

		return this.#runtime.spawnPrivate({ message, config });
	}

	cancelPrivate(request: PrivateAgentRequest): Promise<void> { return this.#runtime.cancelPrivate(request); }

	async waitForPrivateReport(request: PrivateAgentRequest): Promise<ManagedReportRecord | undefined> {
		const report = await this.#runtime.waitForReport(request);

		if (report !== undefined) {await this.#runtime.markReportDelivered(report.id);}

		return report;
	}

	/** Read only successful `web_search` result details from this private request's own transcript. */
	async privateWebSearchResults(request: PrivateAgentRequest): Promise<Array<JsonValue>> {
		const conversation = await this.harness.conversation(request.conversationId, BACKGROUND_CONTEXT);

		if (conversation === undefined) {return [];}

		const results: Array<JsonValue> = [];
		let cursor: Cursor | undefined;

		do {
			const page = await conversation.entries({ order: "ascending" }, 256, cursor, BACKGROUND_CONTEXT);

			for (const entry of page.items) {
				if (!ToolResultEntry.is(entry)) {continue;}

				const message = entry.model?.[0];

				if (message?.role !== "toolResult" || message.toolName !== "web_search" || message.isError) {continue;}

				if (Value.Check(WebSearchDetailsSchema, message.details)) {results.push(Value.Parse(WebSearchDetailsSchema, message.details));}
			}

			cursor = page.next;
		} while (cursor !== undefined);

		return results;
	}

	async #agentConfiguration(preset: AgentPreset | undefined): Promise<AgentChange> {
		const model = preset?.model ?? this.#parentModel;
		const thinkingLevel = preset?.thinking ?? this.#parentThinking;
		validateModelReference(this.#modelRegistry, model, preset?.model === undefined ? "Inherited" : `Preset "${preset.id}"`);
		let tools: Array<ToolRegistration> | undefined;
		let extensions: Array<Extension>;
		const instructions = preset === undefined ? undefined : await skillInstructions(preset, this.#skills);

		if (preset?.tools !== undefined) {
			const selection = selectedTools(preset.tools, this.#publicToolsExtension);
			tools = selection.tools;
			extensions = selection.extensions;
		} else {
			extensions = [CodingTools];
		}

		if (preset?.codemode === true) {
			const codeMode = this.#codemodeExtension?.tools?.find((tool) => tool.name === "codemode");

			if (codeMode === undefined || this.#codemodeExtension === undefined) {throw new Error(`Preset "${preset.id}" enables Code Mode, but its runtime is unavailable.`);}

			if (tools === undefined) {
				tools = [...(CodingTools.tools ?? [])];

				if (!extensions.includes(CodingTools)) {extensions.push(CodingTools);}
			}

			tools = [...tools, codeMode];
			extensions.push(this.#codemodeExtension);
		}

		return preset === undefined
			? tools === undefined
				? { extensions, model, thinkingLevel }
				: { extensions, model, thinkingLevel, tools, modelTools: tools }
			: tools === undefined
				? { extensions, model, thinkingLevel, instructions }
				: { extensions, model, thinkingLevel, instructions, tools, modelTools: tools };
	}

	async #spawnSelected({ preset, presetId, baseName }: PresetSelection, message: string): Promise<SpawnResult> {
		const config = await this.#agentConfiguration(preset);
		const spawned = await this.#runtime.spawn({ name: baseName, message, config });
		await this.root.commit(async (tx) => {
			const state = ensurePiState(await tx.doc(PiManagedAgentsDoc, this.root.id));
			state.agents[spawned.name] = { ...blankMetadata(presetId, preset?.model === undefined, preset?.thinking === undefined) };
		}, BACKGROUND_CONTEXT);

		return spawned;
	}

	send(name: string, message: string): Promise<MessageResult> { return this.#runtime.send(name, message); }
	async list(): Promise<Array<AgentSummary>> {
		const metadata = await this.#piState();

		return (await this.#runtime.list()).map((agent) => ({ ...agent, presetId: metadata.agents[agent.name]?.presetId ?? null }));
	}
	async completedModelUsage(): Promise<Array<ManagedModelUsage>> {
		const [agents, state] = await Promise.all([
			this.#runtime.list(),
			this.harness.snapshot(SubagentsDoc, this.root.id, BACKGROUND_CONTEXT),
		]);

		const references = [
			...agents.map(({ name, conversationId }) => ({ name, conversationId })),
			...(state?.workflowPrivateConversations ?? []).map((conversationId) => ({
				name: "workflow-private",
				conversationId,
				category: "workflow-private" as const,
			})),
		];

		return collectManagedModelUsage(this.harness, references);
	}
	async status(name: string): Promise<AgentSummary> {
		const agent = await this.#runtime.status(name);
		const metadata = await this.#piState();

		return { ...agent, presetId: metadata.agents[agent.name]?.presetId ?? null };
	}
	async footerSummaries(includeIdle = false): Promise<Array<AgentFooterSummary>> {
		const metadata = await this.#piState();

		return (await this.#runtime.footerSummaries(includeIdle)).map((agent) => ({ ...agent, presetId: metadata.agents[agent.name]?.presetId ?? null }));
	}
	activityAgents(): Promise<Array<ManagedAgentActivitySummary>> { return this.#runtime.activityAgents(); }
	herdrDisplayAgents(): Promise<Array<HerdrDisplayAgent>> { return this.activityAgents(); }
	pendingReports() { return this.#runtime.pendingReports(); }
	waitForReport(request: ManagedAgentRequest): Promise<ManagedReportRecord | undefined> { return this.#runtime.waitForReport(request); }
	markReportDelivered(reportId: string) { return this.#runtime.markReportDelivered(reportId); }
	async stats(): Promise<{ total: UsageTotals; rows: Array<StatsRow> }> {
		const stats = await this.#runtime.stats();
		const state = await this.harness.snapshot(SubagentsDoc, this.root.id, BACKGROUND_CONTEXT);
		const privateConversationIds = state?.workflowPrivateConversations ?? [];

		if (privateConversationIds.length === 0) {return stats;}

		const records = await collectManagedModelUsage(this.harness, privateConversationIds.map((conversationId) => ({
			name: "workflow-private",
			conversationId,
			category: "workflow-private" as const,
		})));

		if (records.length === 0) {return stats;}

		const privateUsage: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };

		for (const { usage } of records) {
			privateUsage.input += usage.input;
			privateUsage.output += usage.output;
			privateUsage.cacheRead += usage.cacheRead;
			privateUsage.cacheWrite += usage.cacheWrite;
			privateUsage.totalTokens += usage.totalTokens;
			privateUsage.cost += usage.cost.total;
		}

		const total: UsageTotals = {
			input: stats.total.input + privateUsage.input,
			output: stats.total.output + privateUsage.output,
			cacheRead: stats.total.cacheRead + privateUsage.cacheRead,
			cacheWrite: stats.total.cacheWrite + privateUsage.cacheWrite,
			totalTokens: stats.total.totalTokens + privateUsage.totalTokens,
			cost: stats.total.cost + privateUsage.cost,
		};

		const rows = orderStatsRows([...stats.rows, { name: "Workflow-private", usage: privateUsage }]);

		return { total, rows };
	}
	stop(name: string) { return this.#runtime.stop(name); }
	stopAll() { return this.#runtime.stopAll(); }

	async herdrPaneCreationPending(): Promise<boolean> { return (await this.#piState()).herdrPaneCreationPending === true; }
	async setHerdrPaneCreationPending(pending: boolean): Promise<void> {
		await this.root.commit(async (tx) => { const state = ensurePiState(await tx.doc(PiManagedAgentsDoc, this.root.id)); state.herdrPaneCreationPending = pending; }, BACKGROUND_CONTEXT);
	}
	async herdrTarget(name: string): Promise<HerdrTarget | undefined> {
		const metadata = (await this.#piState()).agents[validateAgentName(name)]?.herdrTarget;

		return metadata === null || metadata === undefined ? undefined : { ...metadata };
	}
	async herdrAgents(): Promise<Array<{ name: string; conversationId: ConversationId }>> {
		const state = await this.#piState(); const agents = await this.#runtime.list();

		return agents.filter(({ name }) => state.agents[name]?.herdrTarget !== null && state.agents[name]?.herdrTarget !== undefined).map(({ name, conversationId }) => ({ name, conversationId }));
	}
	async setHerdrTarget(name: string, target: HerdrTarget | undefined, completePaneCreation = false): Promise<void> {
		const agentName = validateAgentName(name);
		await this.root.commit(async (tx) => {
			const runtime = await tx.doc(SubagentsDoc, this.root.id);

			if (!Object.hasOwn(runtime.agents, agentName)) {throw new Error(`No managed agent named "${agentName}".`);}

			const state = ensurePiState(await tx.doc(PiManagedAgentsDoc, this.root.id));
			const metadata = state.agents[agentName] ?? blankMetadata();

			if (target === undefined) {
				metadata.herdrTarget = null; metadata.herdrOutputVersion = null;
				metadata.herdrDisplayedWorkKey = null; metadata.herdrDisplayedProjection = null;
			} else {
				if (metadata.herdrTarget?.tabId !== target.tabId || metadata.herdrTarget?.paneId !== target.paneId) {
					metadata.herdrTarget = { ...target }; metadata.herdrOutputVersion = null;
					metadata.herdrDisplayedWorkKey = null; metadata.herdrDisplayedProjection = null;
				}

				if (completePaneCreation) {state.herdrPaneCreationPending = false;}
			}

			state.agents[agentName] = metadata;
		}, BACKGROUND_CONTEXT);
	}
	async herdrOutputVersion(name: string): Promise<number | undefined> { return (await this.#piState()).agents[validateAgentName(name)]?.herdrOutputVersion ?? undefined; }
	async setHerdrOutputVersion(name: string, version: number): Promise<void> {
		await this.#setMetadata(name, (metadata) => {
			metadata.herdrOutputVersion = version;

			if (version === 0) { metadata.herdrDisplayedWorkKey = null; metadata.herdrDisplayedProjection = null; }
		});
	}
	async herdrDisplayedWorkKey(name: string): Promise<string | undefined> { return (await this.#piState()).agents[validateAgentName(name)]?.herdrDisplayedWorkKey ?? undefined; }
	setHerdrDisplayedWorkKey(name: string, workKey: string | undefined): Promise<void> { return this.#setMetadata(name, (metadata) => { metadata.herdrDisplayedWorkKey = workKey ?? null; }); }
	async herdrDisplayedProjection(name: string): Promise<string | undefined> { return (await this.#piState()).agents[validateAgentName(name)]?.herdrDisplayedProjection ?? undefined; }
	setHerdrDisplayedProjection(name: string, projection: string | undefined): Promise<void> { return this.#setMetadata(name, (metadata) => { metadata.herdrDisplayedProjection = projection ?? null; }); }
	async updateInherited(model: ModelRef, thinking: ModelThinkingLevel): Promise<void> {
		this.#parentModel = model; this.#parentThinking = thinking;
		await this.root.configure({ model, thinkingLevel: thinking }, BACKGROUND_CONTEXT);
		const runtimeState = await this.harness.snapshot(SubagentsDoc, this.root.id, BACKGROUND_CONTEXT);
		const piState = await this.#piState();

		for (const [name, agent] of Object.entries(runtimeState?.agents ?? {})) {
			const metadata = piState.agents[name];

			const inheritModel = metadata?.inheritModel ?? true;
			const inheritThinking = metadata?.inheritThinking ?? true;

			const change: AgentChange = inheritModel && inheritThinking
				? { model, thinkingLevel: thinking }
				: inheritModel
					? { model }
					: inheritThinking
						? { thinkingLevel: thinking }
						: {};

			if (Object.keys(change).length === 0) {continue;}

			const child = await this.harness.conversation(agent.conversationId, BACKGROUND_CONTEXT);
			await child?.configure(change, BACKGROUND_CONTEXT);
		}
	}
}
