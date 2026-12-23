import { relative, resolve, sep } from "node:path";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentFooterSummary } from "./agent-service.ts";
import type { WorkflowRunEvent } from "@ghita-m/agent-workflows";
import { Type } from "typebox";
import type { Static } from "typebox";
import { Value } from "typebox/value";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const FOOTER_REFRESH_MS = 1000;
const FOOTER_HIDE_DELAY_MS = 3000;
const WORKFLOW_SETTLEMENT_DISPLAY_MS = 3000;
const WORKFLOW_AGENT_SETTLEMENT_DISPLAY_MS = 3000;

interface FooterUsage {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost?: { total?: number };
}

const FooterUsageSchema = Type.Object({
	input: Type.Optional(Type.Number()),
	output: Type.Optional(Type.Number()),
	cacheRead: Type.Optional(Type.Number()),
	cacheWrite: Type.Optional(Type.Number()),
	cost: Type.Optional(Type.Object({ total: Type.Optional(Type.Number()) }, { additionalProperties: true })),
}, { additionalProperties: true });

const FooterSessionEntrySchema = Type.Object({
	type: Type.String(),
	usage: Type.Optional(FooterUsageSchema),
	message: Type.Optional(Type.Object({
		role: Type.Optional(Type.String()),
		usage: Type.Optional(FooterUsageSchema),
	}, { additionalProperties: true })),
}, { additionalProperties: true });

interface FooterSessionEntryRecord {
	type?: unknown;
	usage?: unknown;
	message?: unknown;
}

function parseFooterSessionEntry(value: FooterSessionEntryRecord): FooterSessionEntry | undefined {
	return Value.Check(FooterSessionEntrySchema, value) ? value : undefined;
}

type FooterSessionEntry = Static<typeof FooterSessionEntrySchema>;

interface FooterUsageTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
}

type FooterFactory = Exclude<Parameters<ExtensionContext["ui"]["setFooter"]>[0], undefined>;

export interface AgentFooterContext {
	mode: "tui";
	ui: { setFooter(value: Parameters<ExtensionContext["ui"]["setFooter"]>[0]): void };
	cwd: string;
	model: ExtensionContext["model"];
	thinkingLevel: ExtensionContext["thinkingLevel"];
	getContextUsage: ExtensionContext["getContextUsage"];
	sessionManager: {
		getCwd(): string;
		getEntries(): ReadonlyArray<FooterSessionEntryRecord>;
		getLeafId(): string | null;
		getSessionName(): string | undefined;
	};
}

export interface AgentFooterService {
	footerSummaries(alwaysOn: boolean): Promise<Array<AgentFooterSummary>>;
}

export interface WorkflowFooterAgent {
	label: string;
	status: "starting" | "running" | "completed" | "no_report" | "failed" | "cancelled";
	activity?: string;
}

export interface WorkflowFooterRun {
	runId: string;
	workflowName: string;
	phase?: string;
	latestLog?: string;
	agents: Map<string, WorkflowFooterAgent>;
	settled?: "completed" | "failed" | "cancelled";
}

/** Keep invocation-scoped workflow state independent and briefly retain settlements. */
export class WorkflowProgressTracker {
	readonly #runs = new Map<string, WorkflowFooterRun>();
	readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
	readonly #agentTimers = new Map<string, Map<string, ReturnType<typeof setTimeout>>>();
	readonly #onChange: () => void;
	#disposed = false;

	constructor(onChange: () => void = () => undefined) { this.#onChange = onChange; }

	get runs(): ReadonlyArray<WorkflowFooterRun> { return [...this.#runs.values()]; }

	get hasRuns(): boolean { return this.#runs.size > 0; }

	apply(event: WorkflowRunEvent): void {
		if (this.#disposed) {return;}

		let run = this.#runs.get(event.runId);

		if (event.type === "run.started") {
			if (run === undefined) {
				run = { runId: event.runId, workflowName: event.workflowName, phase: "Starting", agents: new Map() };
				this.#runs.set(event.runId, run);
			}
		} else {
			if (run === undefined || run.settled !== undefined) {return;}

			if (event.type === "phase") {run.phase = event.title;}
			else if (event.type === "log") {run.latestLog = event.message;}
			else if (event.type === "agent.status") {
				if (run.phase === "Starting") {run.phase = "Running";}

				const agent = run.agents.get(event.agentId) ?? { label: event.label ?? event.presetId ?? "Workflow agent", status: event.status };
				agent.label = event.label ?? agent.label;
				agent.status = event.status;
				run.agents.set(event.agentId, agent);

				if (event.status === "starting" || event.status === "running") {this.#clearAgentTimer(event.runId, event.agentId);}
				else {this.#scheduleAgentRemoval(event.runId, event.agentId, event.status);}
			} else if (event.type === "agent.activity") {
				const agent = run.agents.get(event.agentId);

				if (agent !== undefined) {agent.activity = event.message;}
			} else {
				run.settled = event.status;

				const timer = setTimeout(() => {
					this.#timers.delete(event.runId);
					this.#clearAgentTimers(event.runId);
					this.#runs.delete(event.runId);
					this.#onChange();
				}, WORKFLOW_SETTLEMENT_DISPLAY_MS);

				this.#timers.set(event.runId, timer);
			}
		}

		this.#onChange();
	}

	dispose(): void {
		if (this.#disposed) {return;}

		this.#disposed = true;

		for (const timer of this.#timers.values()) {clearTimeout(timer);}

		this.#timers.clear();

		for (const runId of this.#agentTimers.keys()) {this.#clearAgentTimers(runId);}

		this.#runs.clear();
	}

	/** Remove a terminal agent row after the display grace period if its status has not changed. */
	#scheduleAgentRemoval(runId: string, agentId: string, status: WorkflowFooterAgent["status"]): void {
		this.#clearAgentTimer(runId, agentId);

		let timers = this.#agentTimers.get(runId);

		if (timers === undefined) {
			timers = new Map();
			this.#agentTimers.set(runId, timers);
		}

		const timer = setTimeout(() => {
			if (timers.get(agentId) !== timer) {return;}

			timers.delete(agentId);

			if (timers.size === 0) {this.#agentTimers.delete(runId);}

			const agent = this.#runs.get(runId)?.agents.get(agentId);

			if (agent?.status === status) {
				this.#runs.get(runId)?.agents.delete(agentId);
				this.#onChange();
			}
		}, WORKFLOW_AGENT_SETTLEMENT_DISPLAY_MS);

		timers.set(agentId, timer);
	}

	/** Cancel one agent's pending removal timer, dropping the run's timer bucket when empty. */
	#clearAgentTimer(runId: string, agentId: string): void {
		const timers = this.#agentTimers.get(runId);
		const timer = timers?.get(agentId);

		if (timer !== undefined) {
			clearTimeout(timer);
			timers?.delete(agentId);

			if (timers?.size === 0) {this.#agentTimers.delete(runId);}
		}
	}

	/** Cancel all pending agent-removal timers associated with a workflow run. */
	#clearAgentTimers(runId: string): void {
		const timers = this.#agentTimers.get(runId);

		if (timers === undefined) {return;}

		for (const timer of timers.values()) {clearTimeout(timer);}

		this.#agentTimers.delete(runId);
	}
}

function sanitizeWorkflowFooterText(text: string): string {
	let output = "";

	for (let index = 0; index < text.length;) {
		const code = text.codePointAt(index) ?? 0;
		const character = String.fromCodePoint(code);

		if (code === 0x1b || code === 0x9b || code === 0x9d) {
			const csi = code === 0x9b || (code === 0x1b && text[index + 1] === "[");
			const osc = code === 0x9d || (code === 0x1b && text[index + 1] === "]");
			index += code === 0x1b && (csi || osc) ? 2 : character.length;

			if (csi) {
				while (index < text.length) {
					const next = text.codePointAt(index) ?? 0;
					index += String.fromCodePoint(next).length;

					if (next >= 0x40 && next <= 0x7e) {break;}
				}
			} else if (osc) {
				while (index < text.length) {
					const next = text.codePointAt(index) ?? 0;
					index += String.fromCodePoint(next).length;

					if (next === 0x07 || next === 0x9c || (next === 0x1b && text[index] === "\\")) {
						if (next === 0x1b) {index += 1;}

						break;
					}
				}
			} else if (code === 0x1b && index < text.length) {index += 1;}

			continue;
		}

		output += code <= 0x1f || (code >= 0x7f && code <= 0x9f) ? " " : character;
		index += character.length;
	}

	return output.replaceAll(/\s+/g, " ").trim();
}

/** Render only observer-provided workflow metadata; never prompts, reports, or tool I/O. */
export function renderWorkflowProgressLines(runs: ReadonlyArray<WorkflowFooterRun>, width: number): Array<string> {
	if (width <= 0) {return [];}

	const clip = (text: string): string => sanitizeWorkflowFooterText(truncateToWidth(sanitizeWorkflowFooterText(text), width, "…"));
	const lines: Array<string> = [];

	for (const run of runs) {
		const icon = run.settled === "completed" ? "✓" : run.settled === "failed" ? "✗" : run.settled === "cancelled" ? "⊘" : "◌";
		const heading = `${icon} Workflow ${run.workflowName}`;
		const detail = run.settled ?? run.phase;
		const combinedHeading = detail === undefined ? heading : `${heading} · ${detail}`;

		if (visibleWidth(sanitizeWorkflowFooterText(combinedHeading)) <= width) {lines.push(clip(combinedHeading));}
		else {
			lines.push(clip(heading));

			if (detail !== undefined) {lines.push(clip(`  ${detail}`));}
		}

		if (run.latestLog !== undefined) {lines.push(clip(`  note: ${run.latestLog}`));}

		const agents = [...run.agents.values()];
		const activeAgents = agents.filter(({ status }) => status === "starting" || status === "running");
		const settledAgents = agents.filter(({ status }) => status !== "starting" && status !== "running");
		const remainingSlots = Math.max(0, 3 - activeAgents.length);
		const visibleSettledAgents = remainingSlots > 0 ? settledAgents.slice(-remainingSlots) : [];
		const visibleAgents = new Set([...activeAgents, ...visibleSettledAgents]);
		const visible = agents.filter((agent) => visibleAgents.has(agent));

		for (const agent of visible) {
			const parts = [`  ↳ ${agent.label}`, agent.status];

			if (agent.activity !== undefined) {parts.push(agent.activity);}

			lines.push(clip(parts.join(" · ")));
		}

		const omittedSettledCount = settledAgents.length - visibleSettledAgents.length;

		if (omittedSettledCount > 0) {lines.push(clip(`  ↳ ${omittedSettledCount} other agents`));}
	}

	return lines;
}

type FooterTui = Parameters<FooterFactory>[0];

type FooterTheme = Parameters<FooterFactory>[1];

type FooterData = Parameters<FooterFactory>[2];

interface ParentUsageSnapshot {
	leafId: string | null;
	totals: FooterUsageTotals;
	latestCacheHitRate?: number;
}

const parentUsageCache = new WeakMap<AgentFooterContext, ParentUsageSnapshot>();

function formatTokens(count: number): string {
	if (count < 1000) {return `${count}`;}

	if (count < 10_000) {return `${(count / 1000).toFixed(1)}k`;}

	if (count < 1_000_000) {return `${Math.round(count / 1000)}k`;}

	if (count < 10_000_000) {return `${(count / 1_000_000).toFixed(1)}M`;}

	return `${Math.round(count / 1_000_000)}M`;
}

function formatContextWindow(count: number): string {
	if (count >= 1_000_000 && count % 1_000_000 === 0) {return `${count / 1_000_000}M`;}

	return formatTokens(count);
}

function sanitizeLine(text: string): string {
	let withoutEscapeSequences = "";

	for (let index = 0; index < text.length;) {
		const character = text[index];

		if (character === "\u001b" && text[index + 1] === "[") {
			index += 2;

			while (index < text.length) {
				const code = text.codePointAt(index) ?? 0;

				index += 1;

				if (code >= 0x40 && code <= 0x7e) {break;}
			}

			continue;
		}

		withoutEscapeSequences += character;
		index += 1;
	}

	return Array.from(withoutEscapeSequences, (character) => {
		const codePoint = character.codePointAt(0) ?? 0;

		return codePoint <= 0x1f || codePoint === 0x7f ? " " : character;
	}).join("").replaceAll(/ +/g, " ").trim();
}

function shortenCwd(cwd: string): string {
	const home = process.env.HOME ?? process.env.USERPROFILE;

	if (!home) {return cwd;}

	const relativeToHome = relative(resolve(home), resolve(cwd));

	const insideHome = relativeToHome === "" ||
		(relativeToHome !== ".." && !relativeToHome.startsWith(`..${sep}`) && !relativeToHome.startsWith(sep));

	return insideHome ? (relativeToHome === "" ? "~" : `~${sep}${relativeToHome}`) : cwd;
}

function addUsage(totals: FooterUsageTotals, usage: FooterUsage | undefined): void {
	if (usage === undefined) {return;}

	totals.input += usage.input ?? 0;
	totals.output += usage.output ?? 0;
	totals.cacheRead += usage.cacheRead ?? 0;
	totals.cacheWrite += usage.cacheWrite ?? 0;
	totals.cost += usage.cost?.total ?? 0;
}

function getParentUsageSnapshot(context: AgentFooterContext): ParentUsageSnapshot {
	const leafId = context.sessionManager.getLeafId();
	const cached = parentUsageCache.get(context);

	if (cached?.leafId === leafId) {return cached;}

	const totals: FooterUsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
	let latestCacheHitRate: number | undefined;

	for (const entry of context.sessionManager.getEntries()) {
		const value = parseFooterSessionEntry(entry);

		if (value === undefined) {continue;}

		if (value.type === "usage" || value.type === "branch_summary" || value.type === "compaction") {
			addUsage(totals, value.usage);
		} else if (value.type === "message" && value.message?.role === "assistant") {
			const usage = value.message.usage;
			addUsage(totals, usage);

			if (usage !== undefined) {
				const promptTokens = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
				latestCacheHitRate = promptTokens > 0 ? ((usage.cacheRead ?? 0) / promptTokens) * 100 : undefined;
			}
		} else if (value.type === "message" && value.message?.role === "toolResult") {
			addUsage(totals, value.message.usage);
		}
	}

	const snapshot = { leafId, totals, latestCacheHitRate };
	parentUsageCache.set(context, snapshot);

	return snapshot;
}

function getParentFooterLines(
	context: AgentFooterContext,
	theme: FooterTheme,
	footerData: FooterData,
	width: number,
): Array<string> {
	const { totals, latestCacheHitRate } = getParentUsageSnapshot(context);

	let cwd = shortenCwd(context.sessionManager.getCwd() || context.cwd);
	const branch = footerData.getGitBranch();

	if (branch) {cwd = `${cwd} (${branch})`;}

	const sessionName = context.sessionManager.getSessionName();

	if (sessionName) {cwd = `${cwd} • ${sessionName}`;}

	const pwdLine = truncateToWidth(theme.fg("dim", cwd), width, theme.fg("dim", "…"));

	const stats: Array<string> = [];

	if (totals.input) {stats.push(`↑${formatTokens(totals.input)}`);}

	if (totals.output) {stats.push(`↓${formatTokens(totals.output)}`);}

	if (totals.cacheRead) {stats.push(`R${formatTokens(totals.cacheRead)}`);}

	if (totals.cacheWrite) {stats.push(`W${formatTokens(totals.cacheWrite)}`);}

	if ((totals.cacheRead > 0 || totals.cacheWrite > 0) && latestCacheHitRate !== undefined) {
		stats.push(`CH${latestCacheHitRate.toFixed(1)}%`);
	}

	if (totals.cost) {stats.push(`$${totals.cost.toFixed(3)}`);}

	const model = context.model;
	const contextUsage = context.getContextUsage();
	const contextWindow = contextUsage?.contextWindow ?? model?.contextWindow ?? 0;
	const contextPercent = contextUsage?.percent;

	const contextDisplay = contextPercent === null || contextPercent === undefined
		? `?/${contextWindow ? formatTokens(contextWindow) : "?"}`
		: `${contextPercent.toFixed(1)}%/${formatTokens(contextWindow)}`;

	const contextColor = (value: string): string => theme.fg(
		contextPercent !== null && contextPercent !== undefined && contextPercent > 90
			? "error"
			: contextPercent !== null && contextPercent !== undefined && contextPercent > 70
				? "warning"
				: "dim",
		value,
	);

	stats.push(contextColor(contextDisplay));

	let right = model?.id ?? "no-model";

	if (model?.reasoning) {
		const thinking = context.thinkingLevel || "off";
		right += thinking === "off" ? " • thinking off" : ` • ${thinking}`;
	}

	if (footerData.getAvailableProviderCount() > 1 && model) {
		const withProvider = `(${model.provider}) ${right}`;

		if (visibleWidth(stats.join(" ")) + 2 + visibleWidth(withProvider) <= width) {right = withProvider;}
	}

	const left = theme.fg("dim", stats.join(" "));
	const rightText = theme.fg("dim", right);
	const leftWidth = visibleWidth(left);
	const rightWidth = visibleWidth(rightText);
	let statsLine: string;

	if (leftWidth + 2 + rightWidth <= width) {
		statsLine = `${left}${" ".repeat(width - leftWidth - rightWidth)}${rightText}`;
	} else {
		const leftAvailable = Math.max(0, width - rightWidth - 2);

		if (leftAvailable > 0) {
			const clippedLeft = truncateToWidth(left, leftAvailable, theme.fg("dim", "…"));
			statsLine = `${clippedLeft}${" ".repeat(Math.max(1, width - visibleWidth(clippedLeft) - rightWidth))}${rightText}`;
		} else {
			statsLine = truncateToWidth(rightText, width, theme.fg("dim", "…"));
		}
	}

	const lines = [pwdLine, statsLine];

	const statuses = [...footerData.getExtensionStatuses().entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([, text]) => sanitizeLine(text))
		.filter(Boolean);

	if (statuses.length > 0) {
		lines.push(truncateToWidth(statuses.join(" "), width, theme.fg("dim", "…")));
	}

	return lines;
}

function agentSegments(agent: AgentFooterSummary, frame: number, theme: FooterTheme): Array<string> {
	const indicator = agent.active
		? theme.fg("accent", SPINNER_FRAMES[frame % SPINNER_FRAMES.length])
		: agent.queued
			? theme.fg("warning", "…")
			: theme.fg("dim", "○");

	const state = agent.active ? "running" : agent.queued ? "queued" : "idle";
	const identity = `${indicator} ${theme.bold(agent.name)}${agent.fresh ? " [fresh]" : ""} · ${state} (${agent.modelLabel} · thinking ${agent.thinkingLevel})`;
	const context = agent.contextTokens === null ? "ctx ?" : `ctx ≈${formatTokens(agent.contextTokens)}`;
	const contextLimit = agent.contextWindow === null ? "?" : formatContextWindow(agent.contextWindow);

	const contextPercent = agent.contextTokens !== null && agent.contextWindow !== null && agent.contextWindow > 0
		? ` (${Math.round((agent.contextTokens / agent.contextWindow) * 100)}%)`
		: "";

	return [
		identity,
		`${agent.turns} turns`,
		`${agent.toolUses} tool uses`,
		`messages in/out ${agent.incomingCount}/${agent.outgoingCount}`,
		`$${agent.usage.cost.toFixed(6)}`,
		`${context}/${contextLimit}${contextPercent}`,
	];
}

function renderWrappedSegments(segments: ReadonlyArray<string>, width: number, theme: FooterTheme): Array<string> {
	if (width <= 0) {return [];}

	const lines: Array<string> = [];
	let line = "";

	for (const segment of segments) {
		const candidate = line.length === 0 ? segment : `${line} · ${segment}`;

		if (line.length > 0 && visibleWidth(candidate) > width) {
			lines.push(truncateToWidth(line, width, theme.fg("dim", "…")));
			line = `  ${segment}`;
		} else {
			line = candidate;
		}
	}

	if (line.length > 0) {lines.push(truncateToWidth(line, width, theme.fg("dim", "…")));}

	return lines;
}

export function renderAgentFooterLines(
	agents: ReadonlyArray<AgentFooterSummary>,
	width: number,
	spinnerFrame: number,
	includeTasks: boolean,
	theme: FooterTheme,
): Array<string> {
	const lines: Array<string> = [];

	for (const [index, agent] of agents.entries()) {
		const segments = agentSegments(agent, spinnerFrame + index, theme);
		lines.push(...renderWrappedSegments(segments, width, theme));

		if (includeTasks && agent.latestTask.trim()) {
			const task = sanitizeLine(agent.latestTask);
			lines.push(truncateToWidth(`  task: ${task}`, width, theme.fg("dim", "…")));
		}
	}

	return lines;
}

export class AgentFooterController {
	#timer: ReturnType<typeof setTimeout> | undefined;
	#disposed = false;
	#refreshing = false;
	#refreshAgain = false;
	#installed = false;
	#spinnerFrame = 0;
	#agents: Array<AgentFooterSummary> = [];
	#tui: FooterTui | undefined;
	#alwaysOn: boolean;
	#refreshFailureLogged = false;
	readonly #workflowProgress = new WorkflowProgressTracker(() => this.#workflowProgressChanged());

	constructor(
		private readonly context: AgentFooterContext,
		private readonly service: AgentFooterService,
		alwaysOn = false,
		private readonly onError: (error: Error) => void = () => undefined,
	) {
		this.#alwaysOn = alwaysOn;
	}

	setAlwaysOn(alwaysOn: boolean): void {
		if (this.#disposed || this.#alwaysOn === alwaysOn) {return;}

		this.#alwaysOn = alwaysOn;
		this.wake();
	}

	wake(): void {
		if (this.#disposed) {return;}

		if (this.#timer !== undefined) {
			clearTimeout(this.#timer);
			this.#timer = undefined;
		}

		void this.#refresh();
	}

	sessionUsageUpdated(): void {
		if (this.#disposed) {return;}

		parentUsageCache.delete(this.context);
		this.wake();
	}

	workflowEvent(event: WorkflowRunEvent): void {
		this.#workflowProgress.apply(event);
	}

	dispose(): void {
		if (this.#disposed) {return;}

		this.#disposed = true;
		this.#workflowProgress.dispose();

		if (this.#timer !== undefined) {clearTimeout(this.#timer);}

		this.#timer = undefined;

		if (this.#installed) {this.context.ui.setFooter(undefined);}

		this.#installed = false;
		this.#tui = undefined;
		this.#agents = [];
	}

	async #refresh(): Promise<void> {
		if (this.#disposed) {return;}

		if (this.#refreshing) {
			this.#refreshAgain = true;

			return;
		}

		this.#refreshing = true;

		try {
			do {
				this.#refreshAgain = false;
				const agents = await this.service.footerSummaries(this.#alwaysOn);
				this.#refreshFailureLogged = false;

				if (this.#disposed) {return;}

				this.#agents = agents;

				if (agents.some(({ active }) => active)) {
					this.#spinnerFrame = (this.#spinnerFrame + 1) % SPINNER_FRAMES.length;
				}

				if (agents.length > 0 || this.#alwaysOn || this.#workflowProgress.hasRuns) {
					if (!this.#installed) {this.#installFooter();}
					else {this.#tui?.requestRender();}
				} else {
					this.#tui?.requestRender();
				}
			} while (this.#refreshAgain && !this.#disposed);
		} catch (error: unknown) {
			const normalized = error instanceof Error ? error : new Error(String(error));
			// A transient snapshot failure should not take the footer or the extension down.

			if (!this.#refreshFailureLogged) {this.onError(normalized);}

			this.#refreshFailureLogged = true;
		}

		this.#refreshing = false;

		if (this.#disposed) {return;}

		if (this.#refreshAgain) {
			this.#refreshAgain = false;
			void this.#refresh();
		} else if (this.#agents.some(({ active, queued }) => active || queued)) {
			this.#timer = setTimeout(() => {
				this.#timer = undefined;
				void this.#refresh();
			}, FOOTER_REFRESH_MS);
		} else if (this.#installed && !this.#alwaysOn && !this.#workflowProgress.hasRuns) {
			this.#timer = setTimeout(() => {
				this.#timer = undefined;

				if (this.#disposed || this.#agents.length > 0 || this.#workflowProgress.hasRuns) {return;}

				this.context.ui.setFooter(undefined);
				this.#installed = false;
				this.#tui = undefined;
			}, FOOTER_HIDE_DELAY_MS);
		}
	}

	#workflowProgressChanged(): void {
		if (this.#disposed) {return;}

		if (this.#workflowProgress.hasRuns && !this.#installed) {this.#installFooter();}

		this.#tui?.requestRender();

		if (!this.#workflowProgress.hasRuns) {this.wake();}
	}

	#installFooter(): void {
		this.context.ui.setFooter((tui, theme, footerData) => {
			this.#tui = tui;
			const unsubscribe = footerData.onBranchChange(() => tui.requestRender());

			return {
				invalidate() {},
				dispose: () => {
					unsubscribe();

					if (this.#tui === tui) {this.#tui = undefined;}
				},
				render: (width: number) => {
					const defaultLines = getParentFooterLines(this.context, theme, footerData, width);
					const workflowLines = renderWorkflowProgressLines(this.#workflowProgress.runs, width);
					const statusLines = renderAgentFooterLines(this.#agents, width, this.#spinnerFrame, false, theme);
					const leaveRoom = 6;
					const canShowTasks = tui.terminal.rows >= defaultLines.length + statusLines.length + this.#agents.length + leaveRoom;

					const agentLines = canShowTasks
						? renderAgentFooterLines(this.#agents, width, this.#spinnerFrame, true, theme)
						: statusLines;

					return [...workflowLines, ...agentLines, ...defaultLines];
				},
			};
		});
		this.#installed = true;
	}
}
