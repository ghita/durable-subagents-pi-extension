import { describe, expect, it } from "vitest";
import {
	DEFAULT_BASH_MAX_TIMEOUT_SECONDS,
	DEFAULT_BASH_TIMEOUT_SECONDS,
	DEFAULT_MANAGED_AGENT_MAX_TURNS,
	managedBashTimeoutSeconds,
	readManagedAgentExecutionPolicy,
} from "../src/managed-agent-policy.ts";

describe("managed-agent execution policy", () => {
	it("uses finite defaults and validates extension-specific settings", () => {
		expect(readManagedAgentExecutionPolicy(undefined)).toEqual({
			maxTurns: DEFAULT_MANAGED_AGENT_MAX_TURNS,
			bashTimeoutSeconds: DEFAULT_BASH_TIMEOUT_SECONDS,
			bashMaxTimeoutSeconds: DEFAULT_BASH_MAX_TIMEOUT_SECONDS,
		});
		expect(readManagedAgentExecutionPolicy({ durableSubagents: { maxTurns: 8, bashTimeoutSeconds: 30, bashMaxTimeoutSeconds: 45 } }))
			.toEqual({ maxTurns: 8, bashTimeoutSeconds: 30, bashMaxTimeoutSeconds: 45 });
		expect(() => readManagedAgentExecutionPolicy({ durableSubagents: { maxTurns: 0 } })).toThrow(/maxTurns/);
		expect(() => readManagedAgentExecutionPolicy({ durableSubagents: { maxTurns: 9_007_199_254_740_992 } }))
			.toThrow(/maxTurns.*positive safe integer/);
		expect(() => readManagedAgentExecutionPolicy({ durableSubagents: { bashTimeoutSeconds: Infinity } })).toThrow(/bashTimeoutSeconds/);
		expect(() => readManagedAgentExecutionPolicy({ durableSubagents: null })).toThrow(/must be an object/);
	});

	it("defaults Bash timeouts, caps longer requests, and preserves shorter requests in seconds", () => {
		const defaultPolicy = { maxTurns: 100, bashTimeoutSeconds: 80, bashMaxTimeoutSeconds: 90 };
		const cappedPolicy = { maxTurns: 100, bashTimeoutSeconds: 80, bashMaxTimeoutSeconds: 60 };

		expect(managedBashTimeoutSeconds(undefined, defaultPolicy)).toBe(80);
		expect(managedBashTimeoutSeconds(120_000, cappedPolicy)).toBe(60);
		expect(managedBashTimeoutSeconds(2.5, cappedPolicy)).toBe(2.5);
	});
});
