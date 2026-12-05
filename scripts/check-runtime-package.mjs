import { execFileSync } from "node:child_process";
import { gunzipSync } from "node:zlib";
import { mkdtemp, readdir, readFile, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Type } from "typebox";
import { Value } from "typebox/value";

const repository = resolve(fileURLToPath(new URL("..", import.meta.url)));
const packageDirectory = join(repository, "packages", "pi-durable-subagents");

const packageMetadataSchema = Type.Object({
	name: Type.String(),
	version: Type.String(),
	dependencies: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
	peerDependencies: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
}, { additionalProperties: true });

const packageMetadata = JSON.parse(await readFile(join(packageDirectory, "package.json"), "utf8"));

if (!Value.Check(packageMetadataSchema, packageMetadata)) {throw new Error("Invalid runtime package metadata.");}

const metadata = packageMetadata;

if (metadata.name !== "@ghita-m/pi-durable-subagents") {throw new Error("Unexpected managed-agent runtime package name.");}

if ([...Object.keys(metadata.dependencies ?? {}), ...Object.keys(metadata.peerDependencies ?? {})]
	.some((name) => name.includes("pi-coding-agent"))) {
	throw new Error("The reusable managed-agent runtime must not depend on pi-coding-agent.");
}

const temporary = await mkdtemp(join(tmpdir(), "pi-durable-subagents-package-check-"));
const extraction = await mkdtemp(join(repository, "node_modules", ".runtime-package-check-"));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

try {
	execFileSync(npm, ["pack", "--workspace", "packages/pi-durable-subagents", "--pack-destination", temporary], {
		cwd: repository, stdio: "inherit", shell: process.platform === "win32",
	});
	const archiveName = (await readdir(temporary)).find((name) => name.endsWith(".tgz"));

	if (archiveName === undefined) {throw new Error("npm pack did not produce the runtime package tarball.");}

	const archive = gunzipSync(await readFile(join(temporary, archiveName)));
	let offset = 0;

	while (offset + 512 <= archive.length) {
		const header = archive.subarray(offset, offset + 512);

		if (header.every((byte) => byte === 0)) {break;}

		const readField = (start, length) => header.subarray(start, start + length).toString("utf8").replace(/\0.*$/s, "");
		const baseName = readField(0, 100);
		const prefix = readField(345, 155);
		const name = `${prefix ? `${prefix}/` : ""}${baseName}`;
		const size = Number.parseInt(readField(124, 12).trim() || "0", 8);
		const contentStart = offset + 512;

		if ((header[156] === 0 || header[156] === 48) && name.startsWith("package/")) {
			const destination = join(extraction, name.slice("package/".length));
			await mkdir(dirname(destination), { recursive: true });
			await writeFile(destination, archive.subarray(contentStart, contentStart + size));
		}

		offset = contentStart + Math.ceil(size / 512) * 512;
	}

	const packedMetadata = JSON.parse(await readFile(join(extraction, "package.json"), "utf8"));

	if (packedMetadata.name !== metadata.name || packedMetadata.version !== metadata.version) {throw new Error("Packed runtime metadata differs from the workspace package.");}

	const piCodingAgent = join(repository, "node_modules", "@earendil-works", "pi-coding-agent");
	const unavailablePiCodingAgent = join(extraction, ".pi-coding-agent-unavailable");
	await rename(piCodingAgent, unavailablePiCodingAgent);

	try {
		const runtime = await import(pathToFileURL(join(extraction, "dist", "index.js")).href);

		const runtimeApiSchema = Type.Object({ openManagedAgentRuntime: Type.Function([], Type.Unknown()) }, { additionalProperties: true });

		if (!Value.Check(runtimeApiSchema, runtime)) {throw new Error("Runtime open API is not exported by the package tarball.");}
	} finally {
		await rename(unavailablePiCodingAgent, piCodingAgent);
	}
} finally {
	await rm(temporary, { recursive: true, force: true });
	await rm(extraction, { recursive: true, force: true });
}
