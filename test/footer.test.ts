import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Theme } from "@earendil-works/pi-coding-agent";
import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { Terminal, TUI } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { AgentFooterSummary } from "../src/agent-service.ts";
import { MemoryStorage } from "@earendil-works/pi-durable";
import type { ConversationId } from "@earendil-works/pi-durable";
import { AgentFooterController, renderAgentFooterLines, renderWorkflowProgressLines, WorkflowProgressTracker } from "../src/footer.ts";
import type { AgentFooterContext, AgentFooterService } from "../src/footer.ts";

type FooterSet = Exclude<Parameters<ExtensionContext["ui"]["setFooter"]>[0], undefined>;

function testTui(rows: number, requestRender: (force?: boolean) => void): TUI {
	const terminal: Terminal = {
		start: () => undefined,
		stop: () => undefined,
		drainInput: async () => undefined,
		write: () => undefined,
		get columns() { return 160; },
		get rows() { return rows; },
		get kittyProtocolActive() { return false; },
		moveBy: () => undefined,
		hideCursor: () => undefined,
		showCursor: () => undefined,
		clearLine: () => undefined,
		clearFromCursor: () => undefined,
		clearScreen: () => undefined,
		setTitle: () => undefined,
		setProgress: () => undefined,
		setProgramStatus: () => undefined,
	};

	return {
		mode: "regular",
		children: [],
		terminal,
		fullRedraws: 0,
		addChild: () => undefined,
		removeChild: () => undefined,
		clear: () => undefined,
		getShowHardwareCursor: () => false,
		setShowHardwareCursor: () => undefined,
		getClearOnShrink: () => false,
		setClearOnShrink: () => undefined,
		setFocus: () => undefined,
		showOverlay: () => ({
			hide: () => undefined,
			setHidden: () => undefined,
			isHidden: () => false,
			focus: () => undefined,
			unfocus: () => undefined,
			isFocused: () => false,
			getBounds: () => undefined,
		}),
		hideOverlay: () => undefined,
		hasOverlay: () => false,
		start: () => undefined,
		stop: () => undefined,
		renderNow: () => undefined,
		requestRender,
		addInputListener: () => () => undefined,
		removeInputListener: () => undefined,
		onTerminalColorSchemeChange: () => () => undefined,
		setTerminalColorSchemeNotifications: () => undefined,
		setSuspendSignalHandler: () => undefined,
		queryTerminalColors: async () => ({ foreground: { r: 0, g: 0, b: 0 }, background: { r: 0, g: 0, b: 0 }, palette: [] }),
		render: () => [],
		invalidate: () => undefined,
	};
}

class TestTheme extends Theme {
	override fg(_color: ThemeColor, value: string): string {return value;}
	override bold(value: string): string {return value;}
}

const theme = new TestTheme({
	accent: "#a8a8ff", border: "#808080", borderAccent: "#b080ff", borderMuted: "#707070",
	success: "#80ff80", error: "#ff8080", warning: "#ffff80", muted: "#a0a0a0", dim: "#707070",
	text: "#e8e8e8", thinkingText: "#b8b8b8", scrollbarThumb: "#a0a0a0", searchMatchText: "#a0a0a0",
	userMessageText: "#e8e8e8", customMessageText: "#a0a0a0", customMessageLabel: "#a8a8ff",
	toolTitle: "#e8e8e8", toolOutput: "#a0a0a0", mdHeading: "#ffff80", mdLink: "#8080ff",
	mdLinkUrl: "#a0a0a0", mdCode: "#a8a8ff", mdCodeBlock: "#80ff80", mdCodeBlockBorder: "#a0a0a0",
	mdQuote: "#a0a0a0", mdQuoteBorder: "#a0a0a0", mdHr: "#a0a0a0", mdListBullet: "#a8a8ff",
	toolDiffAdded: "#80ff80", toolDiffRemoved: "#ff8080", toolDiffContext: "#a0a0a0",
	syntaxComment: "#a0a0a0", syntaxKeyword: "#8080ff", syntaxFunction: "#ffff80", syntaxVariable: "#80c0ff",
	syntaxString: "#ffffc0", syntaxNumber: "#80ff80", syntaxType: "#a8a8ff", syntaxOperator: "#a0a0a0",
	syntaxPunctuation: "#a0a0a0", thinkingOff: "#707070", thinkingMinimal: "#808080", thinkingLow: "#909090",
	thinkingMedium: "#a0a0a0", thinkingHigh: "#b0b0b0", thinkingXhigh: "#c0c0c0", thinkingMax: "#d0d0d0",
	bashMode: "#80ff80",
}, {
	selectedBg: "#303030", searchMatchBg: "#505020", userMessageBg: "#303050",
	customMessageBg: "#403040", toolPendingBg: "#303030", toolSuccessBg: "#204020", toolErrorBg: "#402020",
}, "truecolor");

const storage = new MemoryStorage();
const footerConversationId = await storage.mintId<ConversationId>();

function summary(name: string, overrides: Partial<AgentFooterSummary> = {}): AgentFooterSummary {
	return {
		name,
		// SAFETY: Preserve the validated boundary type for this assertion.
		conversationId: footerConversationId,
		active: true,
		queued: false,
		presetId: null,
		incomingCount: 2,
		outgoingCount: 1,
		usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: 0.0042 },
		modelLabel: "gpt-6-luna",
		thinkingLevel: "low",
		turns: 12,
		toolUses: 12,
		contextTokens: 29_000,
		contextWindow: 1_000_000,
		latestTask: "Inspect the sample and report the important details.",
		fresh: true,
		...overrides,
	};
}

describe("workflow footer progress", () => {
	it("projects concurrent runs independently with nested child lifecycle and backend activity", () => {
		const tracker = new WorkflowProgressTracker();
		tracker.apply({ type: "run.started", runId: "run-a", seq: 1, workflowName: "research" });
		tracker.apply({ type: "run.started", runId: "run-b", seq: 1, workflowName: "review" });
		tracker.apply({ type: "phase", runId: "run-a", seq: 2, title: "Finding documentation" });
		tracker.apply({ type: "log", runId: "run-b", seq: 2, message: "Comparison started" });
		tracker.apply({ type: "agent.status", runId: "run-a", seq: 3, agentId: "child-a", label: "Researcher", presetId: "researcher", status: "running" });
		tracker.apply({ type: "agent.activity", runId: "run-a", seq: 4, agentId: "child-a", message: "Reading official docs" });
		tracker.apply({ type: "agent.status", runId: "run-b", seq: 3, agentId: "child-b", label: "Reviewer", presetId: "review", status: "starting" });

		const lines = renderWorkflowProgressLines(tracker.runs, 120);
		expect(lines.join("\n")).toContain("Workflow research · Finding documentation");
		expect(lines.join("\n")).toContain("↳ Researcher · running · Reading official docs");
		expect(lines.join("\n")).toContain("Workflow review · Starting");
		expect(lines.join("\n")).toContain("↳ Reviewer · starting");
		expect(tracker.runs).toHaveLength(2);
		tracker.dispose();
	});

	it("removes settled children after three seconds while preserving active progress", async () => {
		vi.useFakeTimers();
		const tracker = new WorkflowProgressTracker();

		try {
			tracker.apply({ type: "run.started", runId: "settling-children", seq: 1, workflowName: "busy" });
			tracker.apply({ type: "agent.status", runId: "settling-children", seq: 2, agentId: "active", label: "Still working", presetId: "worker", status: "running" });
			tracker.apply({ type: "agent.status", runId: "settling-children", seq: 3, agentId: "finished", label: "Finished work", presetId: "worker", status: "completed" });

			await vi.advanceTimersByTimeAsync(2999);
			expect(tracker.runs[0]?.agents.has("finished")).toBe(true);
			expect(renderWorkflowProgressLines(tracker.runs, 120).join(" ")).toContain("Finished work · completed");

			await vi.advanceTimersByTimeAsync(1);
			expect(tracker.runs[0]?.agents.has("finished")).toBe(false);

			const rendered = renderWorkflowProgressLines(tracker.runs, 120).join(" ");
			expect(rendered).toContain("Still working · running");
			expect(rendered).not.toContain("Finished work");
			expect(rendered).not.toContain("other agents");
		} finally {
			tracker.dispose();
			vi.useRealTimers();
		}
	});

	it("keeps active children visible ahead of newer settled children", () => {
		const tracker = new WorkflowProgressTracker();
		tracker.apply({ type: "run.started", runId: "many-children", seq: 1, workflowName: "busy" });
		tracker.apply({ type: "agent.status", runId: "many-children", seq: 2, agentId: "active-old", label: "Active older child", presetId: "worker", status: "running" });

		const settledLabels = ["Settled one", "Settled two", "Settled three", "Settled four"] as const;

		settledLabels.forEach((label, index) => {
			const agentId = `settled-${index + 1}`;
			tracker.apply({ type: "agent.status", runId: "many-children", seq: index * 2 + 3, agentId, label, presetId: "worker", status: "running" });
			tracker.apply({ type: "agent.status", runId: "many-children", seq: index * 2 + 4, agentId, label, presetId: "worker", status: "completed" });
		});

		const lines = renderWorkflowProgressLines(tracker.runs, 120);
		const rendered = lines.join(" ");

		expect(rendered).toContain("Active older child · running");
		expect(rendered).not.toContain("Settled one");
		expect(rendered).not.toContain("Settled two");
		expect(rendered).toContain("Settled three · completed");
		expect(rendered).toContain("Settled four · completed");
		expect(rendered).toContain("↳ 2 other agents");
		tracker.dispose();
	});

	// Regression for #62: every active child remains visible even beyond the compact settled-row capacity.
	it("shows every active child when more than three are running", () => {
		const tracker = new WorkflowProgressTracker();
		tracker.apply({ type: "run.started", runId: "many-active", seq: 1, workflowName: "busy" });
		tracker.apply({ type: "agent.status", runId: "many-active", seq: 2, agentId: "active-1", label: "Active one", presetId: "worker", status: "starting" });
		tracker.apply({ type: "agent.status", runId: "many-active", seq: 3, agentId: "active-2", label: "Active two", presetId: "worker", status: "running" });
		tracker.apply({ type: "agent.status", runId: "many-active", seq: 4, agentId: "active-3", label: "Active three", presetId: "worker", status: "running" });
		tracker.apply({ type: "agent.status", runId: "many-active", seq: 5, agentId: "active-4", label: "Active four", presetId: "worker", status: "running" });
		tracker.apply({ type: "agent.status", runId: "many-active", seq: 6, agentId: "settled-1", label: "Settled one", presetId: "worker", status: "completed" });
		tracker.apply({ type: "agent.status", runId: "many-active", seq: 7, agentId: "settled-2", label: "Settled two", presetId: "worker", status: "failed" });

		const rendered = renderWorkflowProgressLines(tracker.runs, 120).join("\n");

		expect(rendered).toContain("Active one · starting");
		expect(rendered).toContain("Active two · running");
		expect(rendered).toContain("Active three · running");
		expect(rendered).toContain("Active four · running");
		expect(rendered).not.toContain("Settled one");
		expect(rendered).not.toContain("Settled two");
		expect(rendered).toContain("↳ 2 other agents");
		tracker.dispose();
	});

	it("sanitizes and width-truncates footer text and leaves absent activity absent", () => {
		const tracker = new WorkflowProgressTracker();
		tracker.apply({ type: "run.started", runId: "narrow", seq: 1, workflowName: "very-long-workflow-name" });
		tracker.apply({ type: "phase", runId: "narrow", seq: 2, title: "Searching\u001b[31m official docs\u001b[0m\nwith controls" });
		tracker.apply({ type: "agent.status", runId: "narrow", seq: 3, agentId: "child", label: "Reader", presetId: "review", status: "running" });

		const lines = renderWorkflowProgressLines(tracker.runs, 24);
		expect(lines.every((line) => visibleWidth(line) <= 24)).toBe(true);
		expect(lines.join("\n")).not.toContain("\u001b");
		expect(lines.join("\n")).toContain("Searching");
		expect(lines.join("\n")).toContain("Reader");
		expect(lines.join("\n")).not.toContain("Reading");
		tracker.dispose();
	});

	it("installs workflow progress in activity-only mode and hides after settlement cleanup", async () => {
		vi.useFakeTimers();
		let controller: AgentFooterController | undefined;

		try {
			const setFooter = vi.fn();

			const context = {
				mode: "tui",
				ui: { setFooter },
				cwd: "/workspace",
				model: undefined,
				thinkingLevel: "off",
				getContextUsage: () => undefined,
				sessionManager: {
					getCwd: () => "/workspace",
					getEntries: () => [],
					getLeafId: () => null,
					getSessionName: () => undefined,
				},
			} satisfies AgentFooterContext;

			const service = { footerSummaries: vi.fn().mockResolvedValue([]) } satisfies AgentFooterService;

			controller = new AgentFooterController(context, service, false);
			controller.wake();
			await vi.advanceTimersByTimeAsync(0);
			expect(setFooter).not.toHaveBeenCalledWith(expect.any(Function));

			controller.workflowEvent({ type: "run.started", runId: "visible", seq: 1, workflowName: "visible" });
			expect(setFooter).toHaveBeenCalledWith(expect.any(Function));
			controller.workflowEvent({ type: "run.settled", runId: "visible", seq: 2, status: "completed" });
			await vi.advanceTimersByTimeAsync(3000);
			expect(setFooter).not.toHaveBeenLastCalledWith(undefined);
			await vi.advanceTimersByTimeAsync(2999);
			expect(setFooter).not.toHaveBeenLastCalledWith(undefined);
			await vi.advanceTimersByTimeAsync(1);
			expect(setFooter).toHaveBeenLastCalledWith(undefined);
		} finally {
			controller?.dispose();
			vi.useRealTimers();
		}
	});

	it("keeps terminal state visible briefly, then cleans up only that run and its timer", async () => {
		vi.useFakeTimers();
		const changed = vi.fn();
		const tracker = new WorkflowProgressTracker(changed);

		try {
			tracker.apply({ type: "run.started", runId: "settled", seq: 1, workflowName: "short" });
			tracker.apply({ type: "run.settled", runId: "settled", seq: 2, status: "completed" });
			expect(renderWorkflowProgressLines(tracker.runs, 80)[0]).toContain("completed");
			await vi.advanceTimersByTimeAsync(2999);
			expect(tracker.runs).toHaveLength(1);
			await vi.advanceTimersByTimeAsync(1);
			expect(tracker.runs).toHaveLength(0);
			tracker.apply({ type: "run.started", runId: "active", seq: 1, workflowName: "still-running" });
			tracker.apply({ type: "run.started", runId: "cancelled", seq: 1, workflowName: "cancelled-run" });
			tracker.apply({ type: "run.settled", runId: "cancelled", seq: 2, status: "cancelled" });
			await vi.advanceTimersByTimeAsync(3000);
			expect(tracker.runs.map(({ runId }) => runId)).toEqual(["active"]);
			expect(changed).toHaveBeenCalled();
		} finally {
			tracker.dispose();
			vi.useRealTimers();
		}
	});
});

describe("agent footer formatting", () => {
	it("renders the spinner, agent identity, requested metrics, and latest task", () => {
		const lines = renderAgentFooterLines([summary("scout")], 150, 8, true, theme);
		const rendered = lines.join("\n");

		expect(rendered).toContain("⠇ scout [fresh] · running (gpt-6-luna · thinking low)");
		expect(rendered).toContain("12 turns");
		expect(rendered).toContain("12 tool uses");
		expect(rendered).toContain("messages in/out 2/1");
		expect(rendered).toContain("$0.004200");
		expect(rendered).toContain("ctx ≈29k/1M (3%)");
		expect(rendered).toContain("task: Inspect the sample and report the important details.");
	});

	it("renders a queued agent before its child conversation starts", () => {
		const lines = renderAgentFooterLines([summary("scout", { active: false, queued: true })], 150, 8, false, theme);

		expect(lines.join("\n")).toContain("… scout [fresh] · queued (gpt-6-luna · thinking low)");
	});

	it("renders the last agent status as idle when it is no longer running", () => {
		const lines = renderAgentFooterLines([summary("scout", { active: false })], 150, 8, true, theme);
		const rendered = lines.join("\n");

		expect(rendered).toContain("○ scout [fresh] · idle (gpt-6-luna · thinking low)");
		expect(rendered).toContain("task: Inspect the sample and report the important details.");
	});

	it("keeps every running-agent status line on narrow terminals and can omit task previews", () => {
		const agents = [summary("alpha"), summary("beta", { fresh: false, latestTask: "Second task." })];
		const lines = renderAgentFooterLines(agents, 32, 1, false, theme);

		expect(lines.join("\n")).toContain("alpha");
		expect(lines.join("\n")).toContain("beta");
		expect(lines.some((line) => line.includes("task:"))).toBe(false);
		expect(lines.every((line) => visibleWidth(line) <= 32)).toBe(true);
	});

	it("keeps the footer installed for three seconds after the last agent becomes idle", async () => {
		vi.useFakeTimers();
		let controller: AgentFooterController | undefined;

		try {
			const setFooter = vi.fn();

			// SAFETY: Preserve the validated boundary type for this assertion.
			const context = {
				mode: "tui",
				ui: { setFooter },
				cwd: "/workspace",
				model: undefined,
				thinkingLevel: "off",
				getContextUsage: () => undefined,
				sessionManager: {
					getCwd: () => "/workspace",
					getEntries: () => [],
					getLeafId: () => null,
					getSessionName: () => undefined,
				},
			} satisfies AgentFooterContext;

			// SAFETY: Preserve the validated boundary type for this assertion.
			const service = {
				footerSummaries: vi.fn().mockResolvedValueOnce([summary("scout")]).mockResolvedValue([]),
			} satisfies AgentFooterService;

			controller = new AgentFooterController(context, service);
			controller.wake();
			await vi.advanceTimersByTimeAsync(0);
			expect(setFooter).toHaveBeenCalledWith(expect.any(Function));

			await vi.advanceTimersByTimeAsync(1000);
			expect(setFooter).not.toHaveBeenLastCalledWith(undefined);
			await vi.advanceTimersByTimeAsync(2999);
			expect(setFooter).not.toHaveBeenLastCalledWith(undefined);
			await vi.advanceTimersByTimeAsync(1);
			expect(setFooter).toHaveBeenLastCalledWith(undefined);
		} finally {
			controller?.dispose();
			vi.useRealTimers();
		}
	});

	it("keeps an empty footer installed in always-on mode and restores activity-only hiding when disabled", async () => {
		vi.useFakeTimers();
		let controller: AgentFooterController | undefined;

		try {
			const setFooter = vi.fn();

			// SAFETY: Preserve the validated boundary type for this assertion.
			const context = {
				mode: "tui",
				ui: { setFooter },
				cwd: "/workspace",
				model: undefined,
				thinkingLevel: "off",
				getContextUsage: () => undefined,
				sessionManager: {
					getCwd: () => "/workspace",
					getEntries: () => [],
					getLeafId: () => null,
					getSessionName: () => undefined,
				},
			} satisfies AgentFooterContext;

			// SAFETY: Preserve the validated boundary type for this assertion.
			const service = { footerSummaries: vi.fn().mockResolvedValue([]) } satisfies AgentFooterService;
			controller = new AgentFooterController(context, service);
			controller.setAlwaysOn(true);
			await vi.advanceTimersByTimeAsync(0);
			expect(setFooter).toHaveBeenCalledWith(expect.any(Function));

			await vi.advanceTimersByTimeAsync(5000);
			expect(setFooter).not.toHaveBeenLastCalledWith(undefined);

			controller.setAlwaysOn(false);
			await vi.advanceTimersByTimeAsync(0);
			await vi.advanceTimersByTimeAsync(2999);
			expect(setFooter).not.toHaveBeenLastCalledWith(undefined);
			await vi.advanceTimersByTimeAsync(1);
			expect(setFooter).toHaveBeenLastCalledWith(undefined);
		} finally {
			controller?.dispose();
			vi.useRealTimers();
		}
	});

	it("keeps the most recent agent summary visible after it becomes idle in always-on mode", async () => {
		vi.useFakeTimers();
		let controller: AgentFooterController | undefined;
		let factory: FooterSet | undefined;
		let component: ReturnType<FooterSet> | undefined;

		try {
			const setFooter = vi.fn((value: Parameters<ExtensionContext["ui"]["setFooter"]>[0]) => {
				if (value !== undefined) {
					factory = value;
				}
			});

			// SAFETY: Preserve the validated boundary type for this assertion.
			const context = {
				mode: "tui",
				ui: { setFooter },
				cwd: "/workspace",
				model: undefined,
				thinkingLevel: "off",
				getContextUsage: () => undefined,
				sessionManager: {
					getCwd: () => "/workspace",
					getEntries: () => [],
					getLeafId: () => null,
					getSessionName: () => undefined,
				},
			} satisfies AgentFooterContext;

			// SAFETY: Preserve the validated boundary type for this assertion.
			const service = {
				footerSummaries: vi.fn()
					.mockResolvedValueOnce([summary("scout")])
					.mockResolvedValueOnce([summary("scout", { active: false })])
					.mockResolvedValue([]),
			} satisfies AgentFooterService;

			controller = new AgentFooterController(context, service, true);
			controller.wake();
			await vi.advanceTimersByTimeAsync(0);
			expect(factory).toBeTypeOf("function");
			expect(service.footerSummaries).toHaveBeenLastCalledWith(true);

			const requestRender = vi.fn();
			const tui = testTui(30, requestRender);

			const footerData = {
				getGitBranch: () => null,
				getExtensionStatuses: () => new Map(),
				getAvailableProviderCount: () => 1,
				onBranchChange: () => () => undefined,
			};

			component = factory!(tui, theme, footerData);
			expect(component.render(160).join("\n")).toContain("scout [fresh] · running");

			await vi.advanceTimersByTimeAsync(1000);
			expect(component.render(160).join("\n")).toContain("scout [fresh] · idle");
			expect(component.render(160).join("\n")).toContain("task: Inspect the sample and report the important details.");
			await vi.advanceTimersByTimeAsync(5000);
			expect(setFooter).not.toHaveBeenLastCalledWith(undefined);
		} finally {
			controller?.dispose();
			component?.dispose?.();
			vi.useRealTimers();
		}
	});

	it("installs a structured footer for active agents and restores the default on disposal", async () => {
		let factory: FooterSet | undefined;

		const setFooter = vi.fn((value: Parameters<ExtensionContext["ui"]["setFooter"]>[0]) => {
			if (value !== undefined) {
				factory = value;
			}
		});

		// SAFETY: Preserve the validated boundary type for this assertion.
		const workflowPrivateUsage = {
			type: "usage",
			kind: "durable_subagent",
			note: "category=workflow-private; source=child:entry",
			usage: { input: 1234, output: 45, cacheRead: 400, cacheWrite: 100, cost: { total: 0.02 } },
		};

		const sessionEntries = [workflowPrivateUsage];

		const context = {
			mode: "tui",
			ui: { setFooter },
			cwd: "/workspace",
			model: undefined,
			thinkingLevel: "off",
			getContextUsage: () => undefined,
			sessionManager: {
				getCwd: () => "/workspace",
				getEntries: () => sessionEntries,
				getLeafId: () => null,
				getSessionName: () => undefined,
			},
		} satisfies AgentFooterContext;

		// SAFETY: Preserve the validated boundary type for this assertion.
		const service = { footerSummaries: vi.fn().mockResolvedValue([summary("scout")]) } satisfies AgentFooterService;
		const controller = new AgentFooterController(context, service);
		controller.wake();
		await vi.waitFor(() => expect(factory).toBeTypeOf("function"));

		const requestRender = vi.fn();
		const tui = testTui(30, requestRender);

		const footerData = {
			getGitBranch: () => null,
			getExtensionStatuses: () => new Map(),
			getAvailableProviderCount: () => 1,
			onBranchChange: () => () => undefined,
		};

		const component = factory!(tui, theme, footerData);
		const firstRender = component.render(160).join("\n");
		expect(firstRender).toContain("scout [fresh]");
		expect(firstRender).toContain("/workspace");
		expect(firstRender).toContain("↑1.2k");
		expect(firstRender).toContain("↓45");
		expect(firstRender).toContain("R400");
		expect(firstRender).toContain("W100");
		expect(firstRender).toContain("$0.020");

		sessionEntries.push({
			type: "usage",
			kind: "durable_subagent",
			note: "category=workflow-private; source=child:entry-2",
			usage: { input: 500, output: 10, cacheRead: 50, cacheWrite: 20, cost: { total: 0.01 } },
		});
		requestRender.mockClear();
		controller.sessionUsageUpdated();
		await vi.waitFor(() => expect(requestRender).toHaveBeenCalled());
		const updatedRender = component.render(160).join("\n");
		expect(updatedRender).toContain("↑1.7k");
		expect(updatedRender).toContain("↓55");
		expect(updatedRender).toContain("R450");
		expect(updatedRender).toContain("W120");
		expect(updatedRender).toContain("$0.030");
		expect(updatedRender).not.toBe(firstRender);
		controller.dispose();
		expect(setFooter).toHaveBeenLastCalledWith(undefined);
		component.dispose?.();
	});
});
