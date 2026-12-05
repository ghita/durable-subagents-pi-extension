import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";

const runtimeDirectory = "packages/pi-durable-subagents";
const runtimeManifest = JSON.parse(await readFile(new URL(`../${runtimeDirectory}/package.json`, import.meta.url), "utf8"));
const packageSpec = `${runtimeManifest.name}@${runtimeManifest.version}`;
const lookup = spawnSync("npm", ["view", packageSpec, "version", "--json"], { encoding: "utf8" });

if (lookup.error) {throw lookup.error;}

if (lookup.status === 0) {
	process.stdout.write(`${packageSpec} is already published; skipping runtime publish.\n`);
} else {
	const lookupOutput = `${lookup.stdout ?? ""}\n${lookup.stderr ?? ""}`;

	if (!lookupOutput.includes("E404")) {
		process.stderr.write(lookupOutput);
		process.exitCode = lookup.status ?? 1;
	} else {
		process.stdout.write(`${packageSpec} is not published; publishing runtime before the extension.\n`);

		const publish = spawnSync("npm", [
			"publish", "--workspace", runtimeDirectory, "--provenance", "--access", "public",
		], { stdio: "inherit" });

		if (publish.error) {throw publish.error;}

		process.exitCode = publish.status ?? 1;
	}
}
