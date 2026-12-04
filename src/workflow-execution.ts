import { copyJson, isJsonValue, type JsonValue } from "@earendil-works/chord/json";
import { ReadAfterWrite, ReadOnlySession, SessionFailed } from "@earendil-works/pi-durable";
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { AgentService } from "./agent-service.ts";
import { loadApprovedProjectWorkflow, type WorkflowAgentOptions, type WorkflowContext, type WorkflowDefinition } from "./project-workflows.ts";
import { validateAgentName } from "./names.ts";
import { getPresetOrFallback } from "./presets.ts";

export interface ProjectWorkflowHost {
	service: AgentService;
	suppressReportDelivery(name: string): () => void;
}

export interface WorkflowRunOutcome {
	workflowName: string;
	result: JsonValue | undefined;
}

function abortError(signal: AbortSignal): Error {
	return signal.reason instanceof Error ? signal.reason : new DOMException("The workflow run was cancelled.", "AbortError");
}

function isHardRuntimeFailure(error: unknown, signal: AbortSignal): boolean {
	if (signal.aborted) return true;
	if (error instanceof SessionFailed || error instanceof ReadAfterWrite || error instanceof ReadOnlySession) return true;
	if (error instanceof Error && ["AbortError", "ResponseError", "ConnectionError"].includes(error.name)) return true;
	if (error !== null && typeof error === "object" && "code" in error) {
		const code = (error as { code?: unknown }).code;
		if (code === "workflow_limit_reached" || code === "managed_agent_runtime_failure") return true;
	}
	return false;
}

function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(abortError(signal));
	return new Promise<T>((resolve, reject) => {
		const cleanup = (): void => signal.removeEventListener("abort", onAbort);
		const onAbort = (): void => { cleanup(); reject(abortError(signal)); };
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => { cleanup(); resolve(value); },
			(error: unknown) => { cleanup(); reject(error); },
		);
	});
}

function validateJsonInput(value: unknown, label: string): JsonValue {
	if (!isJsonValue(value)) throw new TypeError(`${label} must be a JSON-compatible value.`);
	return copyJson(value);
}

function notifyWorkflowProgress(context: ExtensionContext, workflowName: string, kind: "phase" | "log", message: string): void {
	try { context.ui.notify(`[Workflow ${workflowName}] ${kind}: ${message}`, "info"); }
	catch { /* Transient display must not fail workflow execution. */ }
}

/** Execute one fully approved project workflow and return its strict-JSON result, if any. */
export async function runProjectWorkflow(
	options: {
		cwd: string;
		agentDirectory: string;
		host: ProjectWorkflowHost;
		workflowName: string;
		args?: unknown;
		signal?: AbortSignal;
		definition?: WorkflowDefinition;
		onAgentInvolved?: (name: string) => Promise<void> | void;
		stopInvolvedAgentsOnAbort?: boolean;
		onProgress?: (kind: "phase" | "log", message: string) => void;
	},
): Promise<WorkflowRunOutcome> {
	const { cwd, agentDirectory, host, workflowName } = options;
	if (workflowName.trim() === "") throw new Error("A workflow name is required.");
	const signal = options.signal ?? new AbortController().signal;
	if (signal.aborted) throw abortError(signal);
	const args = validateJsonInput(options.args === undefined ? {} : options.args, "Workflow arguments");
	const prepared = options.definition ?? (await loadApprovedProjectWorkflow(cwd, agentDirectory, workflowName)).definition;
	if (prepared === undefined) throw new Error(`No approved project workflow named "${workflowName}" was found. Run /workflows list to inspect available workflows.`);
	const definition: WorkflowDefinition = prepared;
	if (definition.name !== workflowName) throw new Error(`Prepared workflow "${definition.name}" does not match requested workflow "${workflowName}".`);
	if (signal.aborted) throw abortError(signal);
	const activeAgents = new Set<string>();
	const involvedAgents = new Set<string>();
	const namedAgents = new Map<string, string>();
	const releaseReportSuppressions = new Map<string, () => void>();

	const agent = async (prompt: string, agentOptions: WorkflowAgentOptions): Promise<string> => {
		if (typeof prompt !== "string" || prompt.trim() === "") throw new Error("ctx.agent needs a non-empty prompt.");
		if (agentOptions === null || typeof agentOptions !== "object") throw new Error("ctx.agent needs { name, presetId } options.");
		const name = validateAgentName(agentOptions.name);
		if (typeof agentOptions.presetId !== "string" || agentOptions.presetId.trim() === "") {
			throw new Error("ctx.agent needs a non-empty presetId.");
		}
		const presetId = agentOptions.presetId;
		if (activeAgents.has(name)) throw new Error(`Parallel calls to managed agent "${name}" are not allowed in one workflow run.`);
		activeAgents.add(name);
		try {
			if (signal.aborted) throw abortError(signal);
			const previousPreset = namedAgents.get(name);
			if (previousPreset !== undefined && previousPreset !== presetId) {
				throw new Error(`Managed agent "${name}" is already bound to preset "${previousPreset}" in this workflow run, not "${presetId}".`);
			}
			if (!host.service.presets.entries.has(presetId)) throw new Error(`Preset "${presetId}" was not found.`);
			if (getPresetOrFallback(host.service.presets, presetId) === undefined) {
				throw new Error(`Preset "${presetId}" has no valid definition.`);
			}

			if (!releaseReportSuppressions.has(name)) {
				releaseReportSuppressions.set(name, host.suppressReportDelivery(name));
			}
			await options.onAgentInvolved?.(name);
			if (signal.aborted) throw abortError(signal);
			involvedAgents.add(name);

			let request: Parameters<AgentService["waitForReport"]>[0];
			if (previousPreset !== undefined) {
				request = await host.service.send(name, prompt);
			} else {
				request = await host.service.requestNamedAgent(name, presetId, prompt);
				namedAgents.set(name, presetId);
			}
			if (signal.aborted) {
				await host.service.stop(name).catch(() => undefined);
				throw abortError(signal);
			}

			const report = await withAbort(host.service.waitForReport(request), signal);
			if (signal.aborted) throw abortError(signal);
			if (report === undefined) throw new Error(`Managed agent "${name}" finished without producing a report.`);
			await host.service.markReportDelivered(report.id);
			return report.text;
		} finally {
			activeAgents.delete(name);
		}
	};

	const parallel = async <T>(calls: readonly (() => T | Promise<T>)[]): Promise<Array<T | null>> => {
		const outcomes = await withAbort(Promise.all(calls.map(async (call): Promise<{ value: T | null; error?: unknown }> => {
			try {
				return { value: await call() };
			} catch (error) {
				if (isHardRuntimeFailure(error, signal)) return { value: null, error };
				return { value: null };
			}
		})), signal);
		const hardFailure = outcomes.find((outcome) => outcome.error !== undefined);
		if (hardFailure !== undefined) throw hardFailure.error;
		if (signal.aborted) throw abortError(signal);
		return outcomes.map(({ value }) => value);
	};

	const progress = (kind: "phase" | "log", message: string): void => {
		if (typeof message !== "string" || message.trim() === "") throw new TypeError(`ctx.${kind} needs a non-empty message.`);
		if (!signal.aborted) options.onProgress?.(kind, message);
	};
	const context: WorkflowContext = { signal, agent, parallel, phase: (message) => progress("phase", message), log: (message) => progress("log", message) };
	try {
		const returned: unknown = await withAbort(Promise.resolve().then(() => definition.run(args, context)), signal);
		if (returned === undefined) return { workflowName, result: undefined };
		return { workflowName, result: validateJsonInput(returned, `Result from workflow "${workflowName}"`) };
	} finally {
		if (signal.aborted && options.stopInvolvedAgentsOnAbort !== false) {
			for (const name of involvedAgents) await host.service.stop(name).catch(() => undefined);
		}
		for (const release of releaseReportSuppressions.values()) release();
	}
}

export interface ParsedWorkflowRun {
	workflowName: string;
	args: JsonValue;
}

/** Parse `/workflows run|start <name> [JSON arguments]`; names may be single- or double-quoted. */
export function parseWorkflowRunArguments(source: string, command: "run" | "start" = "run"): ParsedWorkflowRun {
	const input = source.trimStart();
	if (input === "") throw new Error(`Usage: /workflows ${command} <name> [JSON arguments]`);
	let index = 0;
	let name = "";
	const quote = input[0] === "'" || input[0] === '"' ? input[0] : undefined;
	if (quote !== undefined) {
		index = 1;
		let closed = false;
		while (index < input.length) {
			const character = input[index]!;
			if (character === "\\" && index + 1 < input.length) {
				name += input[index + 1]!;
				index += 2;
				continue;
			}
			if (character === quote) {
				index += 1;
				closed = true;
				break;
			}
			name += character;
			index += 1;
		}
		if (!closed) throw new Error("Unclosed quote in workflow name.");
		if (index < input.length && !/\s/.test(input[index]!)) throw new Error("Separate the workflow name from its JSON arguments with whitespace.");
	} else {
		while (index < input.length && !/\s/.test(input[index]!)) {
			name += input[index]!;
			index += 1;
		}
	}
	if (name.trim() === "") throw new Error("A workflow name is required.");
	const json = input.slice(index).trim();
	if (json === "") return { workflowName: name, args: {} };
	let parsed: unknown;
	try { parsed = JSON.parse(json) as unknown; }
	catch (error) { throw new Error(`Workflow arguments must be valid JSON: ${error instanceof Error ? error.message : String(error)}`); }
	return { workflowName: name, args: validateJsonInput(parsed, "Workflow arguments") };
}

export function formatWorkflowResult(outcome: WorkflowRunOutcome): string {
	if (outcome.result === undefined) return `Workflow "${outcome.workflowName}" completed without a result.`;
	return `Workflow "${outcome.workflowName}" completed:\n${JSON.stringify(outcome.result)}`;
}

export async function runWorkflowCommand(
	rawArguments: string,
	context: ExtensionContext,
	agentDirectory: string,
	host: ProjectWorkflowHost,
): Promise<string> {
	const { workflowName, args } = parseWorkflowRunArguments(rawArguments);
	const outcome = await runProjectWorkflow({
		cwd: context.cwd,
		agentDirectory,
		host,
		workflowName,
		args,
		signal: context.signal,
		onProgress: (kind, message) => notifyWorkflowProgress(context, workflowName, kind, message),
	});
	return formatWorkflowResult(outcome);
}

export type ProjectWorkflowToolRunner = (
	workflowName: string,
	args: unknown,
	signal: AbortSignal | undefined,
	context: ExtensionToolContext,
	onProgress: (kind: "phase" | "log", message: string) => void,
) => Promise<WorkflowRunOutcome>;

/** Register the synchronous main-agent tool for running an approved project workflow. */
export function registerProjectWorkflowTool(pi: ExtensionAPI, runner: ProjectWorkflowToolRunner): void {
	pi.registerTool({
		name: "project_workflow",
		label: "Project Workflow",
		promptSnippet: "Run an approved project-local workflow synchronously and return its completed JSON result.",
		description: "Run one approved project-local JavaScript/TypeScript workflow and wait for its completed result. Use action=run with the workflow name and optional JSON arguments. Workflow modules are trusted executable project code and must be approved with /workflows approve first.",
		parameters: Type.Object({
			action: Type.Literal("run"),
			name: Type.String({ description: "The exact name of the approved workflow to run." }),
			args: Type.Optional(Type.Any({ description: "JSON-compatible workflow arguments; defaults to an empty object." })),
		}),
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		execute: async (_toolCallId, args, signal, _onUpdate, context: ExtensionToolContext) => {
			try {
				const result = await runner(args.name, args.args, signal, context,
					(kind, message) => notifyWorkflowProgress(context, args.name, kind, message));
				return {
					content: [{ type: "text" as const, text: formatWorkflowResult(result) }],
					details: result.result === undefined
						? { workflowName: result.workflowName, completed: true, hasResult: false }
						: { workflowName: result.workflowName, completed: true, hasResult: true, result: result.result },
				};
			} catch (error) {
				return {
					content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }],
					details: {},
					isError: true,
				};
			}
		},
	});
}
