/**
 * Session attribution combines two transcript sources without conflating them:
 * - Main-agent usage comes from assistant message entries.
 * - Named managed-agent and workflow-private usage comes from appended `type: "usage"`
 *   entries with `kind: "durable_subagent"`; their notes identify named agents or the
 *   workflow-private category.
 * Other usage entries and session-maintenance model calls stay in separate groups.
 */
import type { Usage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export interface DetailedUsageTotals {
	calls: number;
	input: number;
	output: number;
	imageOutput: number;
	cacheRead: number;
	cacheWrite: number;
	cacheWrite1h: number;
	reasoning: number;
	totalTokens: number;
	costInput: number;
	costOutput: number;
	costCacheRead: number;
	costCacheWrite: number;
	costTotal: number;
	providerReportedCost: number;
	estimatedCost: number;
	providerReportedCalls: number;
	estimatedCalls: number;
}

export interface SessionUsageRow extends DetailedUsageTotals {
	owner: string;
	provider: string;
	model: string;
}

function emptyTotals(): DetailedUsageTotals {
	return {
		calls: 0,
		input: 0,
		output: 0,
		imageOutput: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cacheWrite1h: 0,
		reasoning: 0,
		totalTokens: 0,
		costInput: 0,
		costOutput: 0,
		costCacheRead: 0,
		costCacheWrite: 0,
		costTotal: 0,
		providerReportedCost: 0,
		estimatedCost: 0,
		providerReportedCalls: 0,
		estimatedCalls: 0,
	};
}

function usageTotals(usage: Usage): DetailedUsageTotals {
	const costTotal = usage.cost.total;

	return {
		calls: 1,
		input: usage.input,
		output: usage.output,
		imageOutput: usage.imageOutput ?? 0,
		cacheRead: usage.cacheRead,
		cacheWrite: usage.cacheWrite,
		cacheWrite1h: usage.cacheWrite1h ?? 0,
		reasoning: usage.reasoning ?? 0,
		totalTokens: usage.totalTokens,
		costInput: usage.cost.input,
		costOutput: usage.cost.output,
		costCacheRead: usage.cost.cacheRead,
		costCacheWrite: usage.cost.cacheWrite,
		costTotal,
		providerReportedCost: usage.cost.totalFromProvider === true ? costTotal : 0,
		estimatedCost: usage.cost.totalFromProvider === true ? 0 : costTotal,
		providerReportedCalls: usage.cost.totalFromProvider === true ? 1 : 0,
		estimatedCalls: usage.cost.totalFromProvider === true ? 0 : 1,
	};
}

const TOTAL_KEYS = [
	"calls", "input", "output", "imageOutput", "cacheRead", "cacheWrite", "cacheWrite1h", "reasoning", "totalTokens",
	"costInput", "costOutput", "costCacheRead", "costCacheWrite", "costTotal", "providerReportedCost", "estimatedCost",
	"providerReportedCalls", "estimatedCalls",
] as const satisfies ReadonlyArray<keyof DetailedUsageTotals>;

function add(target: DetailedUsageTotals, source: DetailedUsageTotals): void {
	for (const key of TOTAL_KEYS) {target[key] += source[key];}
}

function ownerForUsage(entry: Extract<SessionEntry, { type: "usage" }>): string {
	if (entry.kind !== "durable_subagent") {return "Other session usage";}

	if (/(?:^|;\s*)category=workflow-private(?:;|$)/.test(entry.note ?? "")) {return "Workflow-private agents";}

	const agent = entry.note?.match(/(?:^|;\s*)agent=([^;]+)/)?.[1]?.trim();

	return agent === undefined || agent === "" ? "Unknown managed agent" : `Agent ${agent}`;
}

/**
 * Read model-response usage from Pi transcript entries and the durable-subagent usage
 * records appended by this extension. Branch-summary/compaction and tool-result
 * usage are shown separately as session maintenance when the transcript records them.
 */
export function collectSessionUsage(entries: ReadonlyArray<SessionEntry>): Array<SessionUsageRow> {
	const rows = new Map<string, SessionUsageRow>();

	for (const entry of entries) {
		let owner: string;
		let provider: string;
		let model: string;
		let usage: Usage | undefined;

		if (entry.type === "message" && entry.message.role === "assistant") {
			owner = "Main agent";
			provider = entry.message.provider;
			model = entry.message.responseModel || entry.message.model;
			usage = entry.message.usage;
		} else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.usage !== undefined) {
			owner = "Session maintenance";
			provider = "unknown provider";
			model = "tool-result usage";
			usage = entry.message.usage;
		} else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage !== undefined) {
			owner = "Session maintenance";
			provider = "unknown provider";
			model = entry.type === "compaction" ? "compaction" : "branch summary";
			usage = entry.usage;
		} else if (entry.type === "usage") {
			owner = ownerForUsage(entry);
			provider = entry.provider;
			model = entry.model;
			usage = entry.usage;
		} else {
			continue;
		}

		if (usage === undefined) {continue;}

		const key = JSON.stringify([owner, provider, model]);
		let row = rows.get(key);

		if (row === undefined) {
			row = { owner, provider, model, ...emptyTotals() };
			rows.set(key, row);
		}

		add(row, usageTotals(usage));
	}

	return [...rows.values()].sort((a, b) => ownerSortKey(a.owner).localeCompare(ownerSortKey(b.owner))
		|| a.provider.localeCompare(b.provider)
		|| a.model.localeCompare(b.model));
}

function ownerSortKey(owner: string): string {
	return owner === "Main agent" ? "" : owner;
}

function sumRows(rows: ReadonlyArray<SessionUsageRow>): DetailedUsageTotals {
	const total = emptyTotals();

	for (const row of rows) {add(total, row);}

	return total;
}

function formatCost(value: number): string {
	return `$${value.toFixed(8)}`;
}

function responseCount(calls: number): string {
	return `${calls.toLocaleString()} response${calls === 1 ? "" : "s"}`;
}

function cacheHitLabel(totals: DetailedUsageTotals): string {
	const promptTokens = totals.input + totals.cacheRead + totals.cacheWrite;

	return promptTokens === 0 ? "CH—" : `CH${((totals.cacheRead / promptTokens) * 100).toFixed(1)}%`;
}

function costSourceLabel(totals: DetailedUsageTotals): string {
	if (totals.providerReportedCalls > 0 && totals.estimatedCalls > 0) {return "mixed cost sources";}

	if (totals.providerReportedCalls > 0) {return "provider-reported cost";}

	if (totals.estimatedCalls > 0) {return "estimated cost";}

	return "cost unavailable";
}

function formatUsageTable(totals: DetailedUsageTotals): string {
	const rows: Array<ReadonlyArray<string>> = [
		["Category", "Tokens", "Cost"],
		["Input", totals.input.toLocaleString(), formatCost(totals.costInput)],
		["Output", totals.output.toLocaleString(), formatCost(totals.costOutput)],
		["  Reasoning (subset)", totals.reasoning.toLocaleString(), "—"],
		["  Image output (subset)", totals.imageOutput.toLocaleString(), "—"],
		["Cache read", totals.cacheRead.toLocaleString(), formatCost(totals.costCacheRead)],
		["Cache write", totals.cacheWrite.toLocaleString(), formatCost(totals.costCacheWrite)],
		["  1h cache write (subset)", totals.cacheWrite1h.toLocaleString(), "—"],
		["Total", totals.totalTokens.toLocaleString(), formatCost(totals.costTotal)],
	];

	if (totals.providerReportedCalls > 0 && totals.estimatedCalls > 0) {
		rows.push(
			["Provider-reported (of total)", "—", formatCost(totals.providerReportedCost)],
			["Estimated (of total)", "—", formatCost(totals.estimatedCost)],
		);
	}

	const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));

	const formatRow = (row: ReadonlyArray<string>) => `│ ${row[0].padEnd(widths[0])} │ ${row[1].padStart(widths[1])} │ ${row[2].padStart(widths[2])} │`;

	const border = (left: string, middle: string, right: string) =>
		`${left}${widths.map((width) => "─".repeat(width + 2)).join(middle)}${right}`;

	return [
		border("┌", "┬", "┐"),
		formatRow(rows[0]),
		border("├", "┼", "┤"),
		...rows.slice(1).map(formatRow),
		border("└", "┴", "┘"),
	].join("\n");
}

/** Format session usage with main-agent, managed-agent, provider, and model attribution. */
export function formatSessionUsage(rows: ReadonlyArray<SessionUsageRow>): string {
	if (rows.length === 0) {return "No model-response usage found in this session.";}

	const total = sumRows(rows);

	const lines = [
		`SESSION USAGE · ${responseCount(total.calls)} · ${costSourceLabel(total)} · ${cacheHitLabel(total)}`,
		formatUsageTable(total),
	];

	const owners = [...new Set(rows.map(({ owner }) => owner))];

	for (const owner of owners) {
		const ownerRows = rows.filter((row) => row.owner === owner);
		const ownerTotal = sumRows(ownerRows);
		const modelLabel = ownerRows.length === 1 ? ` · ${ownerRows[0].provider}/${ownerRows[0].model}` : "";
		lines.push(
			"",
			`${owner.toLocaleUpperCase()} · ${responseCount(ownerTotal.calls)} · ${costSourceLabel(ownerTotal)} · ${cacheHitLabel(ownerTotal)}${modelLabel}`,
			formatUsageTable(ownerTotal),
		);

		if (ownerRows.length > 1) {
			for (const row of ownerRows) {
				lines.push(
					"",
					`  ${row.provider}/${row.model} · ${responseCount(row.calls)} · ${costSourceLabel(row)} · ${cacheHitLabel(row)}`,
					formatUsageTable(row),
				);
			}
		}
	}

	return lines.join("\n");
}
