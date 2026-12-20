import { createBashTool } from "@earendil-works/pi-durable/tools";
import { defineExtension, wrapTool } from "@earendil-works/pi-durable";
import type { Extension } from "@earendil-works/pi-durable";

export const DEFAULT_MANAGED_AGENT_MAX_TURNS = 100;
export const DEFAULT_BASH_TIMEOUT_SECONDS = 120;
export const DEFAULT_BASH_MAX_TIMEOUT_SECONDS = 300;
const MAX_BASH_TIMEOUT_SECONDS = 2_147_483.647;

export interface ManagedAgentExecutionPolicy {
	maxTurns: number;
	bashTimeoutSeconds: number;
	bashMaxTimeoutSeconds: number;
}

const DEFAULT_POLICY: ManagedAgentExecutionPolicy = {
	maxTurns: DEFAULT_MANAGED_AGENT_MAX_TURNS,
	bashTimeoutSeconds: DEFAULT_BASH_TIMEOUT_SECONDS,
	bashMaxTimeoutSeconds: DEFAULT_BASH_MAX_TIMEOUT_SECONDS,
};

// oxlint-disable-next-line quality/no-unsafe-dictionary-type, anti-slop/no-unsafe-dictionary-type -- SAFETY: Pi exposes extension settings as an untyped object; individual values are parsed below.
function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: The caller passes raw settings values and validates their runtime representation here.
function positiveNumber(value: unknown, key: string, integer: boolean): number {
	// oxlint-disable-next-line anti-slop/no-runtime-typeof -- SAFETY: Extension settings are external values; reject non-number JSON values before applying numeric policy.
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || (integer && !Number.isSafeInteger(value))) {
		const expected = integer ? "a positive safe integer" : "a finite number greater than zero";
		throw new TypeError(`Pi setting "durableSubagents.${key}" must be ${expected}.`);
	}

	if (!integer && value > MAX_BASH_TIMEOUT_SECONDS) {
		throw new TypeError(`Pi setting "durableSubagents.${key}" must not exceed ${MAX_BASH_TIMEOUT_SECONDS} seconds.`);
	}

	return value;
}

/** Read and validate extension policy from Pi's effective settings object. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: Pi does not register extension-specific settings, so this boundary parses the raw effective settings object.
export function readManagedAgentExecutionPolicy(settings: unknown): ManagedAgentExecutionPolicy {
	if (!isRecord(settings) || settings.durableSubagents === undefined) {return { ...DEFAULT_POLICY };}

	if (!isRecord(settings.durableSubagents)) {
		throw new TypeError('Pi setting "durableSubagents" must be an object.');
	}

	const configured = settings.durableSubagents;

	return {
		maxTurns: configured.maxTurns === undefined
			? DEFAULT_POLICY.maxTurns
			: positiveNumber(configured.maxTurns, "maxTurns", true),
		bashTimeoutSeconds: configured.bashTimeoutSeconds === undefined
			? DEFAULT_POLICY.bashTimeoutSeconds
			: positiveNumber(configured.bashTimeoutSeconds, "bashTimeoutSeconds", false),
		bashMaxTimeoutSeconds: configured.bashMaxTimeoutSeconds === undefined
			? DEFAULT_POLICY.bashMaxTimeoutSeconds
			: positiveNumber(configured.bashMaxTimeoutSeconds, "bashMaxTimeoutSeconds", false),
	};
}

export function managedBashTimeoutSeconds(requestedTimeout: number | undefined, policy: ManagedAgentExecutionPolicy): number {
	return Math.min(requestedTimeout ?? policy.bashTimeoutSeconds, policy.bashMaxTimeoutSeconds);
}

/** Create a Durable extension whose bash wrapper is selected only by managed child conversations. */
export function createManagedAgentToolsExtension(policy: ManagedAgentExecutionPolicy): Extension {
	const bash = createBashTool();

	return defineExtension({
		name: "managed-agent-execution-policy",
		wraps: [wrapTool(bash, (tool) => ({
			...tool,
			execute(args: { command: string; timeout?: number }, api, context) {
				const timeout = managedBashTimeoutSeconds(args.timeout, policy);

				return tool.execute({ ...args, timeout }, api, context);
			},
		}))],
	});
}

/** Apply an optional preset override, otherwise the extension-wide turn limit. */
export function managedAgentMaxTurns(policy: ManagedAgentExecutionPolicy, presetMaxTurns?: number): number {
	return presetMaxTurns ?? policy.maxTurns;
}
