import { describe, expect, it } from "vitest";
import { runWorkflowDefinition } from "../packages/agent-workflows/src/execution.ts";
import type { WorkflowBackend, WorkflowBackendRun, WorkflowDefinition, WorkflowRunEvent } from "../packages/agent-workflows/src/index.ts";

function definition(run: WorkflowDefinition["run"]): WorkflowDefinition {
	return { name: "observed", description: "Test invocation-scoped progress.", run };
}

function collect(events: Array<WorkflowRunEvent>) {
	return (event: WorkflowRunEvent): void => { events.push(event); };
}

function agentStatuses(events: Array<WorkflowRunEvent>): Array<Extract<WorkflowRunEvent, { type: "agent.status" }>> {
	const statuses: Array<Extract<WorkflowRunEvent, { type: "agent.status" }>> = [];

	for (const event of events) {
		if (event.type === "agent.status") {statuses.push(event);}
	}

	return statuses;
}

function agentActivities(events: Array<WorkflowRunEvent>): Array<Extract<WorkflowRunEvent, { type: "agent.activity" }>> {
	const activities: Array<Extract<WorkflowRunEvent, { type: "agent.activity" }>> = [];

	for (const event of events) {
		if (event.type === "agent.activity") {activities.push(event);}
	}

	return activities;
}

function deferred<T>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((settle) => { resolve = settle; });

	return { promise, resolve };
}

function backendFor(report: string | null = "report"): WorkflowBackend {
	return {
		async start() {
			return { async waitForReport() { return report; }, async cancel() {} } satisfies WorkflowBackendRun;
		},
	};
}

describe("invocation-scoped workflow progress observation", () => {
	it("emits bounded phase/log events in one sequenced run, and allows undefined results", async () => {
		const events: Array<WorkflowRunEvent> = [];

		const outcome = await runWorkflowDefinition({
			backend: backendFor(),
			definition: definition((_input, ctx) => {
				ctx.phase(`  ${"x".repeat(600)}  `);
				ctx.log("safe\u0000 progress");

				return undefined;
			}),
			observer: collect(events),
		});

		expect(outcome).toEqual({ workflowName: "observed", result: undefined });
		expect(events.map(({ type }) => type)).toEqual(["run.started", "phase", "log", "run.settled"]);
		expect(events.map(({ seq }) => seq)).toEqual([1, 2, 3, 4]);
		expect(new Set(events.map(({ runId }) => runId)).size).toBe(1);
		expect(events[1]).toMatchObject({ type: "phase", title: "x".repeat(500) });
		expect(events[2]).toMatchObject({ type: "log", message: "safe  progress" });
		expect(events[3]).toMatchObject({ type: "run.settled", status: "completed" });

		const otherEvents: Array<WorkflowRunEvent> = [];

		await runWorkflowDefinition({ backend: backendFor(), definition: definition(() => null), observer: collect(otherEvents) });
		expect(otherEvents[0]?.runId).not.toBe(events[0]?.runId);
	});

	it("rejects blank phase/log values and does not start a stream for preflight failure", async () => {
		const events: Array<WorkflowRunEvent> = [];

		await expect(runWorkflowDefinition({
			backend: backendFor(),
			definition: definition((_input, ctx) => ctx.phase(" \n\t ")),
			observer: collect(events),
		})).rejects.toThrow(/non-whitespace/);
		expect(events.map(({ type }) => type)).toEqual(["run.started", "run.settled"]);
		expect(events.at(-1)).toMatchObject({ type: "run.settled", status: "failed" });

		const logEvents: Array<WorkflowRunEvent> = [];

		await expect(runWorkflowDefinition({
			backend: backendFor(),
			definition: definition((_input, ctx) => ctx.log(" \n\t ")),
			observer: collect(logEvents),
		})).rejects.toThrow(/non-whitespace/);
		expect(logEvents.map(({ type }) => type)).toEqual(["run.started", "run.settled"]);

		const preflightEvents: Array<WorkflowRunEvent> = [];

		await expect(runWorkflowDefinition({
			backend: backendFor(),
			definition: definition(() => "unreachable"),
			args: new Date(),
			observer: collect(preflightEvents),
		})).rejects.toThrow(/JSON-compatible/);
		expect(preflightEvents).toEqual([]);
	});

	it("reports lifecycle for memoized attempts, including empty reports and no-report outcomes", async () => {
		const events: Array<WorkflowRunEvent> = [];
		const started: Array<string> = [];

		const backend: WorkflowBackend = {
			async start(prompt) {
				started.push(prompt);

				return { async waitForReport() { return prompt === "empty" ? "" : null; }, async cancel() {} };
			},
		};

		const outcome = await runWorkflowDefinition({
			backend,
			definition: definition(async (_input, ctx) => {
				const [one, shared, missing] = await Promise.all([
					ctx.agent("empty", { presetId: "memory", label: "  Review\u0000er " }),
					ctx.agent("empty", { presetId: "memory", label: "  Review\u0000er " }),
					ctx.agent("missing", { presetId: "memory" }),
				]);

				return { one, shared, missing };
			}),
			observer: collect(events),
		});

		expect(outcome.result).toEqual({ one: "", shared: "", missing: null });
		expect(started).toEqual(["empty", "missing"]);
		const statuses = agentStatuses(events);
		expect(statuses.map(({ status }) => status)).toEqual(["starting", "starting", "running", "running", "completed", "no_report"]);
		const firstAgentId = statuses[0]?.agentId ?? "";
		const emptyStatuses = statuses.filter(({ agentId }) => agentId === firstAgentId);
		expect(emptyStatuses.map(({ status }) => status)).toEqual(["starting", "running", "completed"]);
		expect(emptyStatuses[0]).toMatchObject({ label: "Review er", presetId: "memory" });
	});

	it("reports failed start, report validation/failure, and distinct retry IDs", async () => {
		const startEvents: Array<WorkflowRunEvent> = [];

		await expect(runWorkflowDefinition({
			backend: { async start() { throw new Error("start failed"); } },
			definition: definition((_input, ctx) => ctx.agent("start", { presetId: "p" })),
			observer: collect(startEvents),
		})).rejects.toThrow(/failed to start/);
		expect(agentStatuses(startEvents).map(({ status }) => status)).toEqual(["starting", "failed"]);

		// SAFETY: This intentionally violates the backend's runtime contract to verify report validation.
		const malformedReport: unknown = Promise.resolve(42);
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: Exercise an invalid runtime backend report despite the static backend contract.
		const invalidReportPromise = malformedReport as Promise<string | null>;

		for (const waitForReport of [async () => { throw new Error("report failed"); }, async () => invalidReportPromise]) {
			const events: Array<WorkflowRunEvent> = [];

			await expect(runWorkflowDefinition({
				backend: { async start() { return { waitForReport, async cancel() {} }; } },
				definition: definition((_input, ctx) => ctx.agent("report", { presetId: "p" })),
				observer: collect(events),
			})).rejects.toBeTruthy();
			expect(agentStatuses(events).map(({ status }) => status)).toEqual(["starting", "running", "failed"]);
		}

		let attempts = 0;
		const retryEvents: Array<WorkflowRunEvent> = [];

		await runWorkflowDefinition({
			backend: {
				async start() {
					attempts++;

					return {
						async waitForReport() {
							if (attempts === 1) {throw new Error("retry");}

							return "ok";
						},
						async cancel() {},
					};
				},
			},
			definition: definition(async (_input, ctx) => {
				try { await ctx.agent("retry", { presetId: "p" }); }
				catch { /* The first failure intentionally leads to a fresh retry. */ }

				return ctx.agent("retry", { presetId: "p" });
			}),
			observer: collect(retryEvents),
		});
		const retryIds = new Set(agentStatuses(retryEvents).map(({ agentId }) => agentId));
		expect(retryIds).toHaveLength(2);
	});

	it("forwards activity during start, ignores late activity, and works without activity sources", async () => {
		const events: Array<WorkflowRunEvent> = [];

		let savedActivity: ((activity: { message: string }) => void) | undefined;

		const backend: WorkflowBackend = {
			async start(_prompt, _options, _signal, onActivity) {
				savedActivity = onActivity;
				onActivity({ message: "  starting\u0000child " });

				return {
					async waitForReport() {
						onActivity({ message: "waiting" });

						return "done";
					},
					async cancel() {},
				};
			},
		};

		await runWorkflowDefinition({
			backend,
			definition: definition((_input, ctx) => ctx.agent("activity", { presetId: "p" })),
			observer: collect(events),
		});
		savedActivity?.({ message: "too late" });
		expect(agentActivities(events).map(({ message }) => message)).toEqual(["starting child", "waiting"]);

		const noActivityEvents: Array<WorkflowRunEvent> = [];

		await runWorkflowDefinition({ backend: backendFor(), definition: definition((_input, ctx) => ctx.agent("quiet", { presetId: "p" })), observer: collect(noActivityEvents) });
		expect(noActivityEvents.some((event) => event.type === "agent.activity")).toBe(false);
	});

	it("marks unawaited agent work cancelled during outstanding-run cleanup", async () => {
		const events: Array<WorkflowRunEvent> = [];
		const report = deferred<string>();
		const cleanupStarted = deferred<void>();
		const releaseCleanup = deferred<void>();
		let cancels = 0;

		const run = runWorkflowDefinition({
			backend: {
				async start() {
					return {
						async waitForReport() { return report.promise; },
						async cancel() {
							cancels++;
							cleanupStarted.resolve();
							await releaseCleanup.promise;
							report.resolve("unused");
						},
					};
				},
			},
			definition: definition((_input, ctx) => {
				void ctx.agent("unawaited", { presetId: "p" });

				return "done";
			}),
			observer: collect(events),
		});

		await cleanupStarted.promise;
		expect(events.some((event) => event.type === "run.settled")).toBe(false);
		releaseCleanup.resolve();
		const outcome = await run;

		expect(outcome.result).toBe("done");
		expect(cancels).toBe(1);
		expect(agentStatuses(events).map(({ status }) => status)).toEqual(["starting", "running", "cancelled"]);
		expect(events.at(-1)).toMatchObject({ type: "run.settled", status: "completed" });
	});

	it("cancels while backend start is pending and cleans up a handle accepted after abort", async () => {
		const controller = new AbortController();
		const startEntered = deferred<void>();
		const acceptedHandle = deferred<WorkflowBackendRun>();
		const cancelEntered = deferred<void>();
		const releaseCancellation = deferred<void>();
		const events: Array<WorkflowRunEvent> = [];
		let cancellations = 0;
		let reportWaits = 0;

		const run = runWorkflowDefinition({
			backend: {
				async start() {
					startEntered.resolve();

					return acceptedHandle.promise;
				},
			},
			definition: definition((_input, ctx) => ctx.agent("pending start", { presetId: "p" })),
			signal: controller.signal,
			observer: collect(events),
		});

		await startEntered.promise;
		controller.abort();
		acceptedHandle.resolve({
			async waitForReport() {
				reportWaits++;

				return "too late";
			},
			async cancel() {
				cancellations++;
				cancelEntered.resolve();
				await releaseCancellation.promise;
			},
		});

		await cancelEntered.promise;
		expect(events.some((event) => event.type === "run.settled")).toBe(false);
		expect(cancellations).toBe(1);
		releaseCancellation.resolve();
		await expect(run).rejects.toMatchObject({ name: "AbortError" });

		expect(reportWaits).toBe(0);
		expect(agentStatuses(events).map(({ status }) => status)).toEqual(["starting", "running", "cancelled"]);
		expect(events.at(-1)).toMatchObject({ type: "run.settled", status: "cancelled" });
	});

	it("marks a pending start cancelled when it rejects after invocation abort", async () => {
		const controller = new AbortController();
		const startEntered = deferred<void>();
		const events: Array<WorkflowRunEvent> = [];
		let rejectStart!: (error: Error) => void;
		const pendingStart = new Promise<WorkflowBackendRun>((_resolve, reject) => { rejectStart = reject; });

		const run = runWorkflowDefinition({
			backend: {
				async start() {
					startEntered.resolve();

					return pendingStart;
				},
			},
			definition: definition((_input, ctx) => ctx.agent("rejecting start", { presetId: "p" })),
			signal: controller.signal,
			observer: collect(events),
		});

		await startEntered.promise;
		controller.abort();
		rejectStart(new Error("start rejected after abort"));
		await expect(run).rejects.toMatchObject({ name: "AbortError" });

		expect(agentStatuses(events).map(({ status }) => status)).toEqual(["starting", "cancelled"]);
		expect(events.at(-1)).toMatchObject({ type: "run.settled", status: "cancelled" });
	});

	it("orders a late accepted handle's running and cancelled statuses before settlement", async () => {
		const started = deferred<void>();
		const start = deferred<WorkflowBackendRun>();
		const report = deferred<string>();
		const events: Array<WorkflowRunEvent> = [];

		const run = runWorkflowDefinition({
			backend: {
				async start() {
					started.resolve();

					return start.promise;
				},
			},
			definition: definition((_input, ctx) => {
				void ctx.agent("late handle", { presetId: "p" });

				return "done";
			}),
			observer: collect(events),
		});

		await started.promise;
		start.resolve({
			waitForReport() { return report.promise; },
			async cancel() { report.resolve("unused"); },
		});
		await expect(run).resolves.toMatchObject({ result: "done" });
		expect(agentStatuses(events).map(({ status }) => status)).toEqual(["starting", "running", "cancelled"]);
		expect(events.at(-1)).toMatchObject({ type: "run.settled", status: "completed" });
	});

	it("reports cleanup failure in run.settled after cancelling outstanding work", async () => {
		const events: Array<WorkflowRunEvent> = [];
		const report = deferred<string>();

		await expect(runWorkflowDefinition({
			backend: {
				async start() {
					return {
						async waitForReport() { return report.promise; },
						async cancel() {
							report.resolve("unused");
							throw new Error("cleanup failed");
						},
					};
				},
			},
			definition: definition((_input, ctx) => {
				void ctx.agent("cleanup", { presetId: "p" });

				return undefined;
			}),
			observer: collect(events),
		})).rejects.toThrow("cleanup failed");
		expect(events.at(-1)).toMatchObject({ type: "run.settled", status: "failed" });
	});

	it("marks cancellation that wins report waiting and suppresses observer exceptions", async () => {
		const controller = new AbortController();
		const waiting = deferred<string>();
		let cancels = 0;
		const events: Array<WorkflowRunEvent> = [];

		const run = runWorkflowDefinition({
			backend: {
				async start() {
					return {
						waitForReport() { return waiting.promise; },
						async cancel() { cancels++; },
					};
				},
			},
			definition: definition((_input, ctx) => ctx.agent("cancel", { presetId: "p" })),
			signal: controller.signal,
			observer(event) { events.push(event); throw new Error("observer failure"); },
		});

		await new Promise<void>((resolve) => { setImmediate(resolve); });

		controller.abort();
		await expect(run).rejects.toMatchObject({ name: "AbortError" });
		waiting.resolve("too late");
		expect(cancels).toBe(1);
		expect(agentStatuses(events).map(({ status }) => status)).toEqual(["starting", "running", "cancelled"]);
		expect(events.at(-1)).toMatchObject({ type: "run.settled", status: "cancelled" });

		const observerFailureOutcome = await runWorkflowDefinition({
			backend: backendFor(),
			definition: definition((_input, ctx) => {
				ctx.phase("safe phase");

				return "success";
			}),
			observer() { throw new Error("best-effort observer failure"); },
		});

		expect(observerFailureOutcome.result).toBe("success");
	});
});
