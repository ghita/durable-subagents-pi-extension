// Runtime-package wrapper: reads the workspace manifest and delegates publication guards to the shared npm helper.
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { publishIfExactMissing } from "./npm-release.mjs";

export async function publishRuntimeIfNeeded() {
	const runtimeDirectory = "packages/pi-durable-subagents";
	const runtimeManifest = JSON.parse(await readFile(new URL(`../${runtimeDirectory}/package.json`, import.meta.url), "utf8"));

	return publishIfExactMissing({
		name: runtimeManifest.name,
		version: runtimeManifest.version,
		publishArgs: ["publish", "--workspace", runtimeDirectory, "--provenance", "--access", "public"],
		publishedMessage: `${runtimeManifest.name}@${runtimeManifest.version} is already published; skipping runtime publish.`,
		missingMessage: `${runtimeManifest.name}@${runtimeManifest.version} is not published; publishing runtime before the extension.`,
	});
}

const isDirectRun = process.argv[1] !== undefined
	&& import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectRun) {
	try {
		await publishRuntimeIfNeeded();
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
		process.exitCode = 1;
	}
}
