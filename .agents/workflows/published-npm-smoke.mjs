/* global defineWorkflow */
/* oxlint-disable anti-slop/require-readable-spacing, eslint/no-undef */
import { spawn } from "node:child_process";
import { resolve } from "node:path";

export default defineWorkflow({
	name: "published-npm-smoke",
	description: "Run the credential-free end-to-end smoke test against the exact published npm package.",
	async run(input) {
		const projectDirectory = resolve(input?.projectDirectory ?? process.cwd());
		const smokeScript = resolve(projectDirectory, "scripts", "published-npm-smoke.mjs");

		const exitCode = await new Promise((resolveExit, reject) => {
			const child = spawn(process.execPath, [smokeScript], {
				cwd: projectDirectory,
				stdio: "inherit",
			});
			child.on("error", reject);
			child.on("exit", (code, signal) => {
				resolveExit({ code, signal });
			});
		});

		if (exitCode.code !== 0) {
			throw new Error(`Published npm smoke failed (exit ${exitCode.code ?? "unknown"}, signal ${exitCode.signal ?? "none"}).`);
		}

		return { ok: true, smokeScript };
	},
});
