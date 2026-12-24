/* eslint-disable no-console, curly, anti-slop/require-readable-spacing */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const sharedTools = new Set(["typescript", "@types/node"]);
const exactExpected = new Map([
	["typescript", "7.1.2"],
	["@types/node", "22.20.5"],
]);

const failures = [];
const root = JSON.parse(readFileSync("package.json", "utf8"));

for (const [name, expected] of exactExpected) {
	const actual = root.devDependencies?.[name];
	if (actual !== expected) failures.push(`package.json: devDependencies.${name} must be exactly ${expected}, found ${actual ?? "missing"}`);
}

for (const directory of readdirSync("packages", { withFileTypes: true })) {
	if (!directory.isDirectory()) continue;

	const file = join("packages", directory.name, "package.json");
	let manifest;

	try {
		manifest = JSON.parse(readFileSync(file, "utf8"));
	} catch {
		continue;
	}

	for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
		for (const name of Object.keys(manifest[section] ?? {})) {
			if (sharedTools.has(name)) {
				failures.push(`${file}: ${section}.${name} must be declared at the repository root, not in a workspace`);
			}
		}
	}
}

if (failures.length) {
	console.error("Monorepo dependency checks failed:");
	for (const failure of failures) console.error(`  ${failure}`);
	process.exit(1);
}

console.log("Shared development dependencies are centralized and pinned.");
