import { execFileSync } from "node:child_process";
import { gunzipSync } from "node:zlib";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function isCallable(value) {
	return Object.prototype.toString.call(value) === "[object Function]";
}

const repository = resolve(fileURLToPath(new URL("..", import.meta.url)));
const packageDirectory = join(repository, "packages", "pi-durable-tools");
const metadata = JSON.parse(await readFile(join(packageDirectory, "package.json"), "utf8"));

if (metadata.name !== "@ghita-m/pi-durable-tools" || metadata.type !== "module" || metadata.exports?.["."]?.import !== "./dist/index.js") {
	throw new Error("Durable tools package metadata does not expose the expected public ESM entry point.");
}

if (metadata.exports["."].types !== "./dist/index.d.ts") {throw new Error("Durable tools package must publish its TypeScript declarations.");}

const source = await readFile(join(packageDirectory, "src", "index.ts"), "utf8");

if (source.includes("process.env")) {throw new Error("The public tools package must not read ambient process environment variables.");}

const temporary = await mkdtemp(join(tmpdir(), "pi-durable-tools-pack-check-"));

try {
	execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", ["pack", "--workspace", "packages/pi-durable-tools", "--pack-destination", temporary], {
		cwd: repository, stdio: "inherit", shell: process.platform === "win32",
	});
	const archiveName = (await readdir(temporary)).find((name) => name.endsWith(".tgz"));

	if (archiveName === undefined) {throw new Error("npm pack did not produce the Durable tools package tarball.");}

	const archive = gunzipSync(await readFile(join(temporary, archiveName)));
	const files = new Set();
	let offset = 0;

	while (offset + 512 <= archive.length) {
		const header = archive.subarray(offset, offset + 512);

		if (header.every((byte) => byte === 0)) {break;}

		const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/s, "");
		const size = Number.parseInt(header.subarray(124, 136).toString("utf8").replace(/\0.*$/s, "").trim() || "0", 8);
		files.add(name);
		offset += 512 + Math.ceil(size / 512) * 512;
	}

	for (const required of ["package/package.json", "package/dist/index.js", "package/dist/index.d.ts", "package/README.md"]) {
		if (!files.has(required)) {throw new Error(`Packed Durable tools package is missing ${required}.`);}
	}

	const imported = await import(pathToFileURL(join(packageDirectory, "dist", "index.js")).href);

	if (!isCallable(imported.createDurableToolsExtension) || !isCallable(imported.createWebSearchTool)) {
		throw new Error("The built Durable tools package is missing its public ESM exports.");
	}

	process.stdout.write(`Pack validation passed for ${metadata.name}@${metadata.version}.\n`);
} finally {await rm(temporary, { recursive: true, force: true });}
