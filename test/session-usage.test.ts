import type { Usage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { collectSessionUsage, formatSessionUsage } from "../src/session-usage.ts";

function usage(input: number, output: number, costTotal: number, providerReported = false): Usage {
	return {
		input,
		output,
		cacheRead: 2,
		cacheWrite: 1,
		cacheWrite1h: 1,
		reasoning: 3,
		imageOutput: 1,
		totalTokens: input + output + 3,
		cost: {
			input: costTotal / 4,
			output: costTotal / 4,
			cacheRead: costTotal / 4,
			cacheWrite: costTotal / 4,
			total: costTotal,
			totalFromProvider: providerReported,
		},
	};
}

function usageEntry(id: string, values: {
	kind: string;
	provider: string;
	model: string;
	note?: string;
	usage: Usage;
}): Extract<SessionEntry, { type: "usage" }> {
	return { type: "usage", id, parentId: null, timestamp: "2026-01-01T00:00:00.000Z", ...values };
}

describe("session usage breakdown", () => {
	it("separates main-agent and durable-agent usage by provider/model and sums detailed categories", () => {
		const assistant = fauxAssistantMessage("Main response.");

		const entries: Array<SessionEntry> = [
			{
				type: "message",
				id: "main-1",
				parentId: null,
				timestamp: "2026-01-01T00:00:00.000Z",
				message: {
					...assistant,
					provider: "openai",
					model: "gpt-main-alias",
					responseModel: "gpt-main",
					usage: usage(10, 4, 0.037),
				},
			},
			usageEntry("child-1", {
				kind: "durable_subagent", provider: "github-copilot", model: "gpt-agent",
				note: "agent=analyst; source=child:entry-1", usage: usage(3, 8, 0.01, true),
			}),
			usageEntry("child-2", {
				kind: "durable_subagent", provider: "github-copilot", model: "gpt-agent",
				note: "agent=analyst; source=child:entry-2", usage: usage(7, 2, 0.01),
			}),
			{
				type: "branch_summary",
				id: "summary-1",
				parentId: null,
				timestamp: "2026-01-01T00:00:00.000Z",
				fromId: "main-1",
				summary: "Branch summary.",
				usage: usage(50, 5, 0.1),
			},
		];

		const rows = collectSessionUsage(entries);

		expect(rows).toHaveLength(3);
		expect(rows.find(({ owner }) => owner === "Main agent")).toMatchObject({
			provider: "openai", model: "gpt-main", calls: 1,
			input: 10, output: 4, cacheRead: 2, cacheWrite: 1, cacheWrite1h: 1, reasoning: 3, imageOutput: 1, totalTokens: 17,
			costInput: 0.00925, costOutput: 0.00925, costCacheRead: 0.00925, costCacheWrite: 0.00925, costTotal: 0.037,
			providerReportedCost: 0, estimatedCost: 0.037,
		});
		expect(rows.find(({ owner }) => owner === "Agent analyst")).toMatchObject({
			provider: "github-copilot", model: "gpt-agent", calls: 2,
			input: 10, output: 10, cacheRead: 4, cacheWrite: 2, cacheWrite1h: 2, reasoning: 6, imageOutput: 2, totalTokens: 26,
			costTotal: 0.02, providerReportedCost: 0.01, estimatedCost: 0.01,
		});
		expect(rows.find(({ owner }) => owner === "Session maintenance")).toMatchObject({
			model: "branch summary", calls: 1, totalTokens: 58, costTotal: 0.1,
		});

		const formatted = formatSessionUsage(rows);
		expect(formatted).toContain("SESSION USAGE");
		expect(formatted).toContain("MAIN AGENT · 1 response");
		expect(formatted).toContain("AGENT ANALYST · 2 responses");
		expect(formatted).toContain("│   Reasoning (subset)");
		expect(formatted).toContain("Provider-reported (of total)");
		expect(formatted).toContain("Estimated (of total)");
		expect(formatted).toContain("MAIN AGENT · 1 response · estimated cost · CH15.4%");
		expect(formatted).toContain("AGENT ANALYST · 2 responses · mixed cost sources · CH25.0%");
		expect(formatted).toContain("SESSION USAGE · 4 responses · mixed cost sources · CH9.8%");
		expect(formatted).toContain("SESSION MAINTENANCE · 1 response");
		expect(formatted).toContain("unknown provider/branch summary");
	});

	it("groups workflow-private usage without exposing a private child identity", () => {
		const formatted = formatSessionUsage(collectSessionUsage([
			usageEntry("private-1", {
				kind: "durable_subagent", provider: "anthropic", model: "claude-private",
				note: "category=workflow-private; source=child-1:entry-1", usage: usage(5, 3, 0.02),
			}),
			usageEntry("private-2", {
				kind: "durable_subagent", provider: "openai", model: "gpt-private",
				note: "category=workflow-private; source=child-2:entry-2", usage: usage(7, 4, 0.03),
			}),
		]));

		expect(formatted).toContain("WORKFLOW-PRIVATE AGENTS · 2 responses");
		expect(formatted).toContain("anthropic/claude-private");
		expect(formatted).toContain("openai/gpt-private");
		expect(formatted).not.toContain("child-1");
		expect(formatted).not.toContain("child-2");
	});

	it("keeps non-agent usage records separate and labels managed records without a note", () => {
		const rows = collectSessionUsage([
			usageEntry("other", { kind: "extension", provider: "local", model: "counter", usage: usage(1, 2, 0.03) }),
			usageEntry("unknown-agent", { kind: "durable_subagent", provider: "provider", model: "model", usage: usage(0, 1, 0.01) }),
		]);

		expect(rows).toHaveLength(2);
		expect(rows.find(({ owner }) => owner === "Unknown managed agent")).toMatchObject({ totalTokens: 4 });
		expect(rows.find(({ owner }) => owner === "Other session usage")).toMatchObject({ totalTokens: 6 });
	});

	it("omits redundant source rows when all costs are estimated", () => {
		const entries: Array<SessionEntry> = [
			usageEntry("estimate", { kind: "durable_subagent", provider: "provider", model: "model", note: "agent=worker", usage: usage(10, 2, 0.1) }),
		];

		const formatted = formatSessionUsage(collectSessionUsage(entries));

		expect(formatted).toContain("estimated cost · CH15.4%");
		expect(formatted).not.toContain("Provider-reported (of total)");
		expect(formatted).not.toContain("Estimated (of total)");
	});

	it("renders an empty-session message", () => {
		expect(formatSessionUsage([])).toBe("No model-response usage found in this session.");
	});
});
