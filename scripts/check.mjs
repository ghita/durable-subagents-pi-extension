/* eslint-disable no-console, curly, anti-slop/require-readable-spacing */
import { spawn } from "node:child_process";
import { join } from "node:path";

const root = process.cwd();

const steps = [
	["pinned deps", process.execPath, ["scripts/check-pinned-deps.mjs"]],
	["runtime deps", process.execPath, ["scripts/check-runtime-deps.mjs"]],
	["typecheck", process.execPath, ["scripts/typecheck.mjs"]],
	["lint", process.execPath, [join(root, "node_modules", "oxlint", "bin", "oxlint")]],
];

const results = await Promise.all(steps.map(([name, command, args]) => run(name, command, args)));
const failed = results.filter((result) => result.code !== 0);

for (const result of failed) console.error(`check failed: ${result.name} (exit ${result.code})`);
process.exit(failed.length === 0 ? 0 : 1);

function run(name, command, args) {
	return new Promise((done) => {
		const started = performance.now();
		const child = spawn(command, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
		const output = [];

		child.stdout.on("data", (chunk) => output.push(chunk));
		child.stderr.on("data", (chunk) => output.push(chunk));
		child.on("close", (code) => {
			const seconds = ((performance.now() - started) / 1000).toFixed(1);
			const text = Buffer.concat(output).toString().trimEnd();

			console.log(`── ${name} (${seconds} s)${code === 0 ? "" : `: exit ${code}`}${text === "" ? "" : `\n${text}`}`);
			done({ name, code: code ?? 1 });
		});
	});
}
