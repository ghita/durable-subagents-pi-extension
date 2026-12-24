import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";

const require = createRequire(import.meta.url);
const root = resolve(import.meta.dirname, "..");
const tscPackage = require.resolve("typescript/package.json");
const tsc = join(dirname(tscPackage), "bin", "tsc");
const cache = join(root, "node_modules", ".cache", "check");

mkdirSync(cache, { recursive: true });

const result = spawnSync(process.execPath, [
	tsc,
	"--noEmit",
	"--incremental",
	"--tsBuildInfoFile",
	join(cache, "root.tsbuildinfo"),
], { cwd: root, stdio: "inherit", shell: false });

process.exit(result.status ?? 1);
