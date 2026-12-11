/* oxlint-disable anti-slop/require-readable-spacing */
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { lookupExactNpmVersion, npmExecutable, waitForExactNpmVersion } from "../scripts/npm-release.mjs";
import { getCredentialFreeEnvironment, hasAgentsCommand, hasAgentsHelpNotify, hasWorkflowListNotify, stopRpcChild } from "../scripts/published-npm-smoke.mjs";

describe("published npm release helpers", () => {
	it("uses a spawn-safe npm executable name", () => {
		expect(npmExecutable()).toBe(process.platform === "win32" ? "npm.cmd" : "npm");
	});

	it("recognizes an exact published package version", () => {
		const lookup = lookupExactNpmVersion({
			name: "example-package",
			version: "1.2.3",
			spawn: (() => ({ status: 0, stdout: '"1.2.3"\n', stderr: "" })),
			npm: "npm",
		});

		expect(lookup).toMatchObject({ published: true, packageSpec: "example-package@1.2.3", resolvedVersion: "1.2.3" });
	});

	it("bounds an individual npm lookup with a timeout", () => {
		const timedOutError = Object.assign(new Error("spawnSync timed out"), { code: "ETIMEDOUT" });
		const spawn = vi.fn(() => ({
			status: null,
			signal: "SIGKILL",
			stdout: "",
			stderr: "",
			error: timedOutError,
		}));

		expect(() => lookupExactNpmVersion({
			name: "example-package",
			version: "1.2.3",
			lookupTimeoutMs: 20_000,
			spawn,
			npm: "npm",
		})).toThrow(/npm lookup timed out after 20s/);
		expect(spawn).toHaveBeenCalledWith("npm", ["view", "example-package@1.2.3", "version", "--json"], {
			encoding: "utf8",
			timeout: 20_000,
			killSignal: "SIGKILL",
			shell: process.platform === "win32",
		});
	});

	it("limits per-lookup timeout to the remaining overall deadline", async () => {
		let clock = 0;
		const observedTimeouts: Array<number> = [];
		const lookup = vi.fn(async ({ lookupTimeoutMs }: { lookupTimeoutMs: number }) => {
			observedTimeouts.push(lookupTimeoutMs);
			clock += lookupTimeoutMs;
			throw new Error("npm lookup timed out");
		});
		const sleep = vi.fn(async (milliseconds: number) => {
			clock += milliseconds;
		});

		await expect(waitForExactNpmVersion({
			name: "example-package",
			version: "1.2.3",
			timeoutMs: 25_000,
			intervalMs: 10_000,
			lookupTimeoutMs: 20_000,
			lookup,
			now: (() => clock),
			sleep,
		})).rejects.toThrow(/Timed out after 25s/);
		expect(observedTimeouts).toEqual([20_000]);
		expect(sleep).toHaveBeenCalledTimes(1);
	});

	it("treats only an npm E404-style lookup as a missing exact version", () => {
		const missing = lookupExactNpmVersion({
			name: "example-package",
			version: "1.2.3",
			spawn: (() => ({ status: 1, stdout: "", stderr: "npm ERR! code E404\n" })),
			npm: "npm",
		});
		expect(missing.published).toBe(false);

		expect(() => lookupExactNpmVersion({
			name: "example-package",
			version: "1.2.3",
			spawn: (() => ({ status: 2, stdout: "", stderr: "registry unavailable" })),
			npm: "npm",
		})).toThrow(/Unexpected npm lookup failure/);
	});

	it("rejects a successful lookup that does not return the exact version", () => {
		expect(() => lookupExactNpmVersion({
			name: "example-package",
			version: "1.2.3",
			spawn: (() => ({ status: 0, stdout: '"1.2.2"\n', stderr: "" })),
			npm: "npm",
		})).toThrow(/expected exact version 1\.2\.3/);
	});

	it("polls a missing exact version until it becomes available", async () => {
		let calls = 0;
		const lookup = vi.fn(async () => {
			calls++;
			return calls < 3
				? { published: false, packageSpec: "example-package@1.2.3" }
				: { published: true, packageSpec: "example-package@1.2.3", resolvedVersion: "1.2.3" };
		});
		const sleep = vi.fn(async () => undefined);

		await expect(waitForExactNpmVersion({
			name: "example-package",
			version: "1.2.3",
			timeoutMs: 300_000,
			intervalMs: 10_000,
			lookup,
			now: (() => 0),
			sleep,
		})).resolves.toMatchObject({ published: true });
		expect(lookup).toHaveBeenCalledTimes(3);
		expect(sleep).toHaveBeenCalledTimes(2);
	});

	it("retries transient registry and network failures until availability", async () => {
		let calls = 0;
		const lookup = vi.fn(async () => {
			calls++;
			if (calls === 1) {
				throw new Error("npm ERR! code ECONNRESET\nsocket hang up");
			}
			if (calls === 2) {
				throw new Error("Unexpected npm lookup failure (exit 1). HTTP 503 Service Unavailable");
			}
			return { published: true, packageSpec: "example-package@1.2.3", resolvedVersion: "1.2.3" };
		});
		const sleep = vi.fn(async () => undefined);

		await expect(waitForExactNpmVersion({
			name: "example-package",
			version: "1.2.3",
			timeoutMs: 300_000,
			intervalMs: 10_000,
			lookup,
			now: (() => 0),
			sleep,
		})).resolves.toMatchObject({ published: true });
		expect(lookup).toHaveBeenCalledTimes(3);
		expect(sleep).toHaveBeenCalledTimes(2);
	});

	it("fails immediately on persistent lookup errors instead of polling", async () => {
		const lookup = vi.fn(async () => {
			throw new Error("Unexpected npm lookup failure (exit 1). npm ERR! code E403 authentication required");
		});

		await expect(waitForExactNpmVersion({
			name: "example-package",
			version: "1.2.3",
			lookup,
			now: (() => 0),
			sleep: (async () => undefined),
		})).rejects.toThrow(/E403 authentication required/);
		expect(lookup).toHaveBeenCalledTimes(1);
	});

	it("times out after five minutes when exact npm availability keeps failing", async () => {
		let clock = 0;
		const lookup = vi.fn(async () => {
			throw new Error("npm ERR! code EAI_AGAIN getaddrinfo temporary DNS failure");
		});
		const sleep = vi.fn(async (milliseconds: number) => {
			clock += milliseconds;
		});

		await expect(waitForExactNpmVersion({
			name: "example-package",
			version: "1.2.3",
			timeoutMs: 300_000,
			intervalMs: 10_000,
			lookup,
			now: (() => clock),
			sleep,
		})).rejects.toThrow(/Timed out after 300s/);
		expect(lookup).toHaveBeenCalledTimes(30);
		expect(sleep).toHaveBeenCalledTimes(30);
	});

	it("verifies the agents extension command and help notification text", () => {
		expect(hasAgentsCommand([{ name: "agents", source: "extension" }, { name: "help", source: "prompt" }])).toBe(true);
		expect(hasAgentsCommand([{ name: "agents", source: "prompt" }])).toBe(false);
		expect(hasAgentsHelpNotify([{
			type: "extension_ui_request",
			method: "notify",
			message: "/agents help\nManage persistent named background agents",
		}])).toBe(true);
		expect(hasAgentsHelpNotify([{
			type: "extension_ui_request",
			method: "notify",
			message: "some other notification",
		}])).toBe(false);
		expect(hasWorkflowListNotify([{
			type: "extension_ui_request",
			method: "notify",
			message: String.raw`Project workflow folder: /tmp/example\nTrust state: untrusted`,
		}])).toBe(true);
		expect(hasWorkflowListNotify([])).toBe(false);
	});

	it("SIGKILLs an RPC child after the SIGTERM grace period and clears cleanup timers", async () => {
		vi.useFakeTimers();
		try {
			const stdinEnd = vi.fn();
			const kill = vi.fn((_signal: NodeJS.Signals) => true);
			const child = Object.assign(new EventEmitter(), {
				stdin: { end: stdinEnd },
				exitCode: null,
				signalCode: null,
				kill,
			});

			const stopping = stopRpcChild(child, { graceMs: 2000, killGraceMs: 500 });
			expect(stdinEnd).toHaveBeenCalledTimes(1);
			expect(kill).toHaveBeenCalledWith("SIGTERM");

			await vi.advanceTimersByTimeAsync(2000);
			expect(kill).toHaveBeenCalledWith("SIGKILL");
			await vi.advanceTimersByTimeAsync(500);
			await stopping;
			expect(kill).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("clears RPC fallback timers when the child exits after SIGTERM", async () => {
		vi.useFakeTimers();
		try {
			const kill = vi.fn((_signal: NodeJS.Signals) => true);
			const child = Object.assign(new EventEmitter(), {
				stdin: { end: vi.fn() },
				exitCode: null,
				signalCode: null,
				kill,
			});

			const stopping = stopRpcChild(child, { graceMs: 2000, killGraceMs: 500 });
			child.emit("exit");
			await stopping;
			await vi.advanceTimersByTimeAsync(5000);
			expect(kill).toHaveBeenCalledTimes(1);
			expect(kill).toHaveBeenCalledWith("SIGTERM");
		} finally {
			vi.useRealTimers();
		}
	});

	it("uses a minimal credential-free environment for smoke processes", () => {
		const env = getCredentialFreeEnvironment({
			PATH: "/usr/bin",
			SystemRoot: String.raw`C:\Windows`,
			TEMP: String.raw`C:\Temp`,
			HOME: "/home/runner",
			PI_CODING_AGENT_DIR: "/tmp/pi-agent",
			OPENAI_API_KEY: "must-not-leak",
			ANTHROPIC_API_KEY: "must-not-leak",
			GITHUB_TOKEN: "must-not-leak",
			ACTIONS_RUNTIME_TOKEN: "must-not-leak",
			NPM_CONFIG_TOKEN: "must-not-leak",
			MY_ARBITRARY_SECRET: "must-not-leak",
			KEEP_ME: "must-not-leak",
		});

		expect(env).toMatchObject({
			PATH: "/usr/bin",
			SystemRoot: String.raw`C:\Windows`,
			TEMP: String.raw`C:\Temp`,
			HOME: "/home/runner",
			PI_CODING_AGENT_DIR: "/tmp/pi-agent",
			NO_COLOR: "1",
			PI_OFFLINE: "1",
		});
		for (const name of [
			"OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GITHUB_TOKEN", "ACTIONS_RUNTIME_TOKEN",
			"NPM_CONFIG_TOKEN", "MY_ARBITRARY_SECRET", "KEEP_ME",
		]) {
			expect(env).not.toHaveProperty(name);
		}
	});
});
