/* eslint-disable no-console, curly, anti-slop/require-readable-spacing, no-empty, unicorn/prefer-string-replace-all */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join, relative, resolve } from "node:path";

const scriptPath = import.meta.filename;

export function packageNameFromSpecifier(specifier) {
	if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("node:") || isBuiltin(specifier)) return null;
	if (/^[a-z][a-z\d+.-]*:/i.test(specifier)) return null;
	const parts = specifier.split("/");
	return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

export function extractRuntimeImports(source, fileName) {
	void fileName;
	const imports = new Set();
	const text = source
		.replace(/\/\*[\s\S]*?\*\//g, " ")
		.replace(/(^|[^\\])\/\/.*$/gm, "$1 ");

	for (const match of text.matchAll(/\bimport\s+([\s\S]*?)\s+from\s*["']([^"']+)["']/g)) {
		const clause = match[1].trim();
		if (/^type\b/.test(clause)) continue;
		if (/^\{/.test(clause)) {
			const elements = clause.slice(1, -1).split(",").map((element) => element.trim()).filter(Boolean);
			if (elements.length > 0 && elements.every((element) => /^type\b/.test(element))) continue;
		}
		imports.add(match[2]);
	}

	for (const match of text.matchAll(/\bimport\s*["']([^"']+)["']/g)) imports.add(match[1]);

	for (const match of text.matchAll(/\bexport\s+([\s\S]*?)\s+from\s*["']([^"']+)["']/g)) {
		const clause = match[1].trim();
		if (/^type\b/.test(clause)) continue;
		if (/^\{/.test(clause)) {
			const elements = clause.slice(1, -1).split(",").map((element) => element.trim()).filter(Boolean);
			if (elements.length > 0 && elements.every((element) => /^type\b/.test(element))) continue;
		}
		imports.add(match[2]);
	}

	for (const match of text.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) imports.add(match[1]);
	for (const match of text.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g)) {
		const prefix = text.slice(0, match.index).split("\n").at(-1) ?? "";
		if (!/\bimport\s+type\b/.test(prefix)) imports.add(match[1]);
	}

	return [...imports];
}

export function findSourceRoots(repository) {
	const roots = [{ directory: repository, manifest: join(repository, "package.json") }];
	const packagesDirectory = join(repository, "packages");

	let entries = [];
	try {
		entries = readdirSync(packagesDirectory, { withFileTypes: true });
	} catch {}

	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const directory = join(packagesDirectory, entry.name);
		const manifest = join(directory, "package.json");
		try {
			statSync(manifest);
			roots.push({ directory, manifest });
		} catch {}
	}
	return roots;
}

function sourceFiles(directory, rootDir) {
	const roots = rootDir ? [join(directory, rootDir)] : [join(directory, "src")];
	const files = [];

	for (const root of roots) {
		try {
			walk(root);
		} catch {}
	}

	return files;

	function walk(directory) {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const path = join(directory, entry.name);
			if (entry.isDirectory()) walk(path);
			else if (/\.(?:[cm]?ts|tsx)$/.test(entry.name)) files.push(path);
		}
	}
}

export function checkRuntimeDependencies(repository) {
	const failures = [];

	for (const { directory, manifest: manifestPath } of findSourceRoots(repository)) {
		let manifest;
		try {
			manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
		} catch {
			continue;
		}

		const declared = new Set([
			...Object.keys(manifest.dependencies ?? {}),
			...Object.keys(manifest.optionalDependencies ?? {}),
			...Object.keys(manifest.peerDependencies ?? {}),
		]);

		let rootDir = null;
		try {
			const buildConfig = JSON.parse(readFileSync(join(directory, "tsconfig.build.json"), "utf8"));
			rootDir = buildConfig.compilerOptions?.rootDir ?? null;
		} catch {}

		for (const file of sourceFiles(directory, rootDir)) {
			const source = readFileSync(file, "utf8");
			for (const specifier of extractRuntimeImports(source, file)) {
				const packageName = packageNameFromSpecifier(specifier);
				if (packageName !== null && !declared.has(packageName)) {
					failures.push(`${relative(repository, file)}: runtime import "${specifier}" is not declared in dependencies, optionalDependencies, or peerDependencies`);
				}
			}
		}
	}

	return failures;
}

const main = resolve(process.argv[1] ?? "") === scriptPath;
if (main) {
	const repository = resolve(import.meta.dirname, "..");
	const failures = checkRuntimeDependencies(repository);
	if (failures.length > 0) {
		console.error("Runtime dependency validation failed:");
		for (const failure of failures) console.error(`  ${failure}`);
		process.exit(1);
	}
	console.log("Runtime imports are declared in package dependencies.");
}
