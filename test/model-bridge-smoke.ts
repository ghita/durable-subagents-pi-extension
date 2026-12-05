import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { spawn } from "node:child_process";
import { Type } from "typebox";
import { Value } from "typebox/value";

type SmokeResult = { provider?: string; model?: string; text?: string; error?: string };

const directory = await mkdtemp(join(tmpdir(), "pi-durable-model-bridge-"));
const resultPath = join(directory, "result.json");
const extensionPath = resolve("test/model-bridge-smoke-extension.ts");
const selectedModel = process.env.PI_DURABLE_MODEL?.trim();
const modelArgs = selectedModel ? ["--model", selectedModel] : [];

try {
	const output = await new Promise<string>((resolveOutput, reject) => {
		const child = spawn(
			"pi",
			[
				"--no-session",
				"--no-extensions",
				"--extension",
				extensionPath,
				"--no-tools",
				...modelArgs,
				"--print",
				"Reply with exactly: main turn ok.",
			],
			{
				env: { ...process.env, PI_DURABLE_BRIDGE_RESULT: resultPath },
				shell: process.platform === "win32",
				stdio: ["ignore", "pipe", "pipe"],
			},
		);

		let captured = "";
		child.stdout.setEncoding("utf8").on("data", (part: string) => (captured += part));
		child.stderr.setEncoding("utf8").on("data", (part: string) => (captured += part));
		child.once("error", reject);
		child.once("close", (code) => (code === 0 ? resolveOutput(captured) : reject(new Error(`pi exited ${code}: ${captured}`))));
	});

	const parsed: unknown = JSON.parse(await readFile(resultPath, "utf8"));

	const SmokePayload = Type.Object({
		provider: Type.Optional(Type.String()),
		model: Type.Optional(Type.String()),
		text: Type.Optional(Type.String()),
		error: Type.Optional(Type.String()),
	});

	if (!Value.Check(SmokePayload, parsed)) {
		throw new Error(`Unexpected bridge result payload: ${JSON.stringify(parsed)}`);
	}

	const result: SmokeResult = parsed;

	if (result.error !== undefined) {throw new Error(result.error);}

	if (result.provider === undefined || !result.text?.toLowerCase().includes("durable bridge ok")) {
		throw new Error(`Unexpected bridge result: ${JSON.stringify(result)}\nPi output: ${output}`);
	}

	process.stdout.write(`Pi ModelRegistry bridge succeeded with ${result.provider}/${result.model}: ${result.text}\n`);
} finally {
	await rm(directory, { recursive: true, force: true });
}
