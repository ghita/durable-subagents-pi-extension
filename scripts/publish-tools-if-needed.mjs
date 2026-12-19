// Public-tools package wrapper: publish only this workspace when its exact version is absent from npm.
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { publishIfExactMissing } from "./npm-release.mjs";

export async function publishToolsIfNeeded() {
	const directory = "packages/pi-durable-tools";
	const manifest = JSON.parse(await readFile(new URL(`../${directory}/package.json`, import.meta.url), "utf8"));

	return publishIfExactMissing({
		name: manifest.name,
		version: manifest.version,
		publishArgs: ["publish", "--workspace", directory, "--provenance", "--access", "public"],
		publishedMessage: `${manifest.name}@${manifest.version} is already published; skipping public tools package publish.`,
		missingMessage: `${manifest.name}@${manifest.version} is not published; publishing public tools package.`,
	});
}

const isDirectRun = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectRun) {
	try {await publishToolsIfNeeded();}
	catch (error) {
		process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
		process.exitCode = 1;
	}
}
