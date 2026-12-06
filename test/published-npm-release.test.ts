/* oxlint-disable anti-slop/require-readable-spacing */
import { describe, expect, it, vi } from "vitest";
import { lookupExactNpmVersion, waitForExactNpmVersion } from "../scripts/npm-release.mjs";
import { getCredentialFreeEnvironment, hasAgentsCommand, hasAgentsHelpNotify } from "../scripts/published-npm-smoke.mjs";

describe("published npm release helpers", () => {
	it("recognizes an exact published package version", () => {
		const lookup = lookupExactNpmVersion({
			name: "example-package",
			version: "1.2.3",
			spawn: (() => ({ status: 0, stdout: '"1.2.3"\n', stderr: "" })),
			npm: "npm",
		});

		expect(lookup).toMatchObject({ published: true, packageSpec: "example-package@1.2.3", resolvedVersion: "1.2.3" });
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
