// Extension-package wrapper: reads the root manifest and delegates publication guards to the shared npm helper.
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { publishIfExactMissing } from "./npm-release.mjs";

export async function publishExtensionIfNeeded() {
	const extensionManifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));

	return publishIfExactMissing({
		name: extensionManifest.name,
		version: extensionManifest.version,
		publishArgs: ["publish", "--provenance", "--access", "public"],
		publishedMessage: `${extensionManifest.name}@${extensionManifest.version} is already published; skipping extension publish.`,
		missingMessage: `${extensionManifest.name}@${extensionManifest.version} is not published; publishing extension.`,
	});
}

const isDirectRun = process.argv[1] !== undefined
	&& import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectRun) {
	try {
		await publishExtensionIfNeeded();
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
		process.exitCode = 1;
	}
}
