import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { createPiModelBridge } from "./model-bridge.ts";
import {
	type AgentChange,
	type Conversation,
	type ConversationId,
	type Harness,
	type ModelRef,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import type { Extension } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	ManagedAgentService,
	type AgentFooterSummary as RuntimeAgentFooterSummary,
	type AgentSummary as RuntimeAgentSummary,
	type ManagedAgentActivitySummary,
	type ManagedAgentRequest,
	type ManagedReportRecord,
	type MessageResult,
	type SpawnResult,
	type StatsRow,
	type UsageTotals,
} from "pi-durable-subagents";
import { getPresetOrFallback, type AgentPreset, type PresetCatalog } from "./presets.ts";
import { PiManagedAgentsDoc, SubagentsDoc, type PiManagedAgentMetadata, type PiManagedAgentsState } from "./agent-state.ts";
import { validateAgentName } from "./names.ts";
import { withAgentNameReservation } from "./agent-name-reservations.ts";

export interface AgentSummary extends RuntimeAgentSummary { presetId: string | null }
export interface AgentFooterSummary extends RuntimeAgentFooterSummary { presetId: string | null }
export type { ManagedAgentActivitySummary, MessageResult, SpawnResult, StatsRow, UsageTotals };
export { aggregateUsage, orderStatsRows } from "pi-durable-subagents";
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
}

const DURABLE_TOOL_NAMES = ["read", "write", "edit", "bash"] as const;
function toolRegistrations(names: readonly string[] | undefined): ToolRegistration[] | undefined {
	if (names === undefined) return undefined;
	const byName = new Map((CodingTools.tools ?? []).map((tool) => [tool.name, tool]));
	return names.map((name) => {
		if (!(DURABLE_TOOL_NAMES as readonly string[]).includes(name)) throw new Error(`Unsupported durable tool "${name}".`);
		const tool = byName.get(name);
		if (tool === undefined) throw new Error(`Durable coding tool "${name}" is unavailable.`);
		return tool;
	});
}
function validateModelReference(registry: ModelRegistry, model: ModelRef, source: string): void {
	const resolved = registry.find(model.provider, model.modelId);
	if (resolved === undefined) throw new Error(`${source} model "${model.provider}/${model.modelId}" is not present in Pi's model registry.`);
	if (!registry.hasConfiguredAuth(resolved)) throw new Error(`${source} model "${model.provider}/${model.modelId}" is unavailable with Pi's configured provider authentication.`);
}
function choosePreset(catalog: PresetCatalog, requestedName: string | undefined, requestedPresetId: string | undefined): {
	preset?: AgentPreset; presetId: string | null; baseName: string;
} {
	const explicitPresetId = requestedPresetId === "" ? undefined : requestedPresetId;
	if (explicitPresetId !== undefined && !catalog.entries.has(explicitPresetId)) throw new Error(`Preset "${explicitPresetId}" was not found.`);
	const selectedId = explicitPresetId ?? (requestedName !== undefined && catalog.entries.has(requestedName) ? requestedName : undefined);
	const preset = getPresetOrFallback(catalog, selectedId);
	const baseName = requestedName ?? selectedId;
	if (baseName === undefined) throw new Error("Spawn needs a meaningful name, or a preset ID to use as its name.");
	return { preset, presetId: preset?.id ?? null, baseName: validateAgentName(baseName) };
}

function ensurePiState(state: PiManagedAgentsState): PiManagedAgentsState { state.agents ??= {}; return state; }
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
	readonly #runtime: ManagedAgentService;

	constructor(options: AgentServiceOptions) {
		this.harness = options.harness; this.root = options.root; this.cwd = options.cwd;
		this.presets = options.presets; this.#modelRegistry = options.modelRegistry;
		this.#parentModel = options.parentModel; this.#parentThinking = options.parentThinking;
		this.#codemodeExtension = options.codemodeExtension;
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
			if (!Object.hasOwn(runtime.agents, name)) throw new Error(`No managed agent named "${name}".`);
			const state = ensurePiState(await tx.doc(PiManagedAgentsDoc, this.root.id));
			const metadata = state.agents[name] ?? blankMetadata();
			update(metadata); state.agents[name] = metadata;
		}, BACKGROUND_CONTEXT);
	}

	async spawn(requestedName: string | undefined, requestedPresetId: string | undefined, message: string): Promise<SpawnResult> {
		const selected = choosePreset(this.presets, requestedName, requestedPresetId);
		return withAgentNameReservation(this, selected.baseName, () => this.#spawnSelected(selected, message));
	}

	/** Atomically reuse an exact named agent with the requested preset, or create it once. */
	async requestNamedAgent(name: string, presetId: string, message: string): Promise<SpawnResult | MessageResult> {
		const agentName = validateAgentName(name);
		const selected = choosePreset(this.presets, agentName, presetId);
		return withAgentNameReservation(this, agentName, async () => {
			const existing = (await this.list()).find((agent) => agent.name === agentName);
			if (existing !== undefined) {
				if (existing.presetId !== selected.presetId) {
					throw new Error(`Managed agent "${agentName}" uses preset "${existing.presetId ?? "(none)"}", not requested preset "${selected.presetId}".`);
				}
				return this.send(agentName, message);
			}

			const spawned = await this.#spawnSelected(selected, message);
			if (spawned.name !== agentName) {
				throw new Error(`Managed agent name "${agentName}" is already in use; the runtime selected "${spawned.name}" instead.`);
			}
			return spawned;
		});
	}

	async #spawnSelected(
		{ preset, presetId, baseName }: ReturnType<typeof choosePreset>,
		message: string,
	): Promise<SpawnResult> {
		const model = preset?.model ?? this.#parentModel;
		const thinkingLevel = preset?.thinking ?? this.#parentThinking;
		validateModelReference(this.#modelRegistry, model, preset?.model === undefined ? "Inherited" : `Preset "${preset.id}"`);
		let tools = toolRegistrations(preset?.tools);
		let extensions: Extension[] = [CodingTools];
		if (preset?.codemode === true) {
			const codeMode = this.#codemodeExtension?.tools?.find((tool) => tool.name === "codemode");
			if (codeMode === undefined || this.#codemodeExtension === undefined) throw new Error(`Preset "${preset.id}" enables Code Mode, but its runtime is unavailable.`);
			tools ??= [...(CodingTools.tools ?? [])];
			tools = [...tools, codeMode as ToolRegistration];
			extensions = [CodingTools, this.#codemodeExtension];
		}
		const config: AgentChange = {
			extensions,
			model,
			thinkingLevel,
			...(preset === undefined ? {} : { instructions: preset.instructions }),
			...(tools === undefined ? {} : { tools, modelTools: tools }),
		};
		const spawned = await this.#runtime.spawn({ name: baseName, message, config });
		await this.root.commit(async (tx) => {
			const state = ensurePiState(await tx.doc(PiManagedAgentsDoc, this.root.id));
			state.agents[spawned.name] = { ...blankMetadata(presetId, preset?.model === undefined, preset?.thinking === undefined) };
		}, BACKGROUND_CONTEXT);
		return spawned;
	}

	send(name: string, message: string): Promise<MessageResult> { return this.#runtime.send(name, message); }
	async list(): Promise<AgentSummary[]> {
		const metadata = await this.#piState();
		return (await this.#runtime.list()).map((agent) => ({ ...agent, presetId: metadata.agents[agent.name]?.presetId ?? null }));
	}
	async status(name: string): Promise<AgentSummary> {
		const agent = await this.#runtime.status(name);
		const metadata = await this.#piState();
		return { ...agent, presetId: metadata.agents[agent.name]?.presetId ?? null };
	}
	async footerSummaries(includeIdle = false): Promise<AgentFooterSummary[]> {
		const metadata = await this.#piState();
		return (await this.#runtime.footerSummaries(includeIdle)).map((agent) => ({ ...agent, presetId: metadata.agents[agent.name]?.presetId ?? null }));
	}
	activityAgents(): Promise<ManagedAgentActivitySummary[]> { return this.#runtime.activityAgents(); }
	herdrDisplayAgents(): Promise<HerdrDisplayAgent[]> { return this.activityAgents(); }
	pendingReports() { return this.#runtime.pendingReports(); }
	waitForReport(request: ManagedAgentRequest): Promise<ManagedReportRecord | undefined> { return this.#runtime.waitForReport(request); }
	markReportDelivered(reportId: string) { return this.#runtime.markReportDelivered(reportId); }
	stats() { return this.#runtime.stats(); }
	stop(name: string) { return this.#runtime.stop(name); }
	stopAll() { return this.#runtime.stopAll(); }

	async herdrPaneCreationPending(): Promise<boolean> { return (await this.#piState()).herdrPaneCreationPending === true; }
	async setHerdrPaneCreationPending(pending: boolean): Promise<void> {
		await this.root.commit(async (tx) => { const state = ensurePiState(await tx.doc(PiManagedAgentsDoc, this.root.id)); state.herdrPaneCreationPending = pending; }, BACKGROUND_CONTEXT);
	}
	async herdrTarget(name: string): Promise<HerdrTarget | undefined> {
		const metadata = (await this.#piState()).agents[validateAgentName(name)]?.herdrTarget;
		return metadata == null ? undefined : { ...metadata };
	}
	async herdrAgents(): Promise<Array<{ name: string; conversationId: ConversationId }>> {
		const state = await this.#piState(); const agents = await this.#runtime.list();
		return agents.filter(({ name }) => state.agents[name]?.herdrTarget != null).map(({ name, conversationId }) => ({ name, conversationId }));
	}
	async setHerdrTarget(name: string, target: HerdrTarget | undefined, completePaneCreation = false): Promise<void> {
		const agentName = validateAgentName(name);
		await this.root.commit(async (tx) => {
			const runtime = await tx.doc(SubagentsDoc, this.root.id);
			if (!Object.hasOwn(runtime.agents, agentName)) throw new Error(`No managed agent named "${agentName}".`);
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
				if (completePaneCreation) state.herdrPaneCreationPending = false;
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
			const change = {
				...((metadata?.inheritModel ?? true) ? { model } : {}),
				...((metadata?.inheritThinking ?? true) ? { thinkingLevel: thinking } : {}),
			};
			if (Object.keys(change).length === 0) continue;
			const child = await this.harness.conversation(agent.conversationId, BACKGROUND_CONTEXT);
			await child?.configure(change, BACKGROUND_CONTEXT);
		}
	}
}
