import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function isCallable(value) {
	return Object.prototype.toString.call(value) === "[object Function]";
}

const repository = resolve(fileURLToPath(new URL("..", import.meta.url)));
const packageDirectory = join(repository, "packages", "agent-workflows");
const metadata = JSON.parse(await readFile(join(packageDirectory, "package.json"), "utf8"));

if (metadata.name !== "@ghita-m/agent-workflows") {throw new Error("Unexpected workflow package name.");}

if (Object.keys(metadata.dependencies ?? {}).some((name) => name !== "typebox") || Object.keys(metadata.peerDependencies ?? {}).length !== 0) {
	throw new Error("The standalone workflow package must not require host, Pi, or Durable dependencies.");
}

if (metadata.exports?.["."]?.types !== "./dist/index.d.ts") {throw new Error("The workflow package must publish its TypeScript declarations.");}

if (Object.keys(metadata.exports ?? {}).some((key) => key !== ".")) {throw new Error("The workflow package must not export internal source-loader entry points.");}

const temporary = await mkdtemp(join(tmpdir(), "agent-workflows-package-smoke-"));
const tarballDirectory = temporary;
const cleanInstallDirectory = join(temporary, "install");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

try {
	execFileSync(npm, ["pack", "--workspace", "packages/agent-workflows", "--pack-destination", tarballDirectory], {
		cwd: repository,
		stdio: "inherit",
		shell: process.platform === "win32",
	});
	const archive = (await readdir(tarballDirectory)).find((name) => name.endsWith(".tgz"));

	if (archive === undefined) {throw new Error("npm pack did not produce the workflow package tarball.");}

	await mkdir(cleanInstallDirectory, { recursive: true });
	await writeFile(join(cleanInstallDirectory, "package.json"), JSON.stringify({ name: "workflow-package-smoke", private: true, allowScripts: {} }));
	await writeFile(join(temporary, "package.json"), JSON.stringify({ name: "workflow-package-smoke-root", private: true, allowScripts: {} }));
	const isolatedNpmConfig = join(temporary, "npmrc");
	await writeFile(isolatedNpmConfig, "");
	execFileSync(npm, ["install", "--global", "--prefix", cleanInstallDirectory, "--userconfig", isolatedNpmConfig, "--globalconfig", isolatedNpmConfig, join(tarballDirectory, archive), "--no-audit", "--no-fund"], {
		cwd: temporary,
		stdio: "inherit",
		shell: process.platform === "win32",
	});

	const globalNodeModules = execFileSync(npm, ["root", "--global", "--prefix", cleanInstallDirectory, "--userconfig", isolatedNpmConfig, "--globalconfig", isolatedNpmConfig], {
		cwd: temporary,
		encoding: "utf8",
		shell: process.platform === "win32",
	}).trim();

	const installedRoot = join(globalNodeModules, "@ghita-m", "agent-workflows");
	const installedMetadata = JSON.parse(await readFile(join(installedRoot, "package.json"), "utf8"));

	if (installedMetadata.name !== metadata.name || installedMetadata.version !== metadata.version) {
		throw new Error("Clean-installed workflow package metadata did not match the workspace package.");
	}

	const declaration = await readFile(join(installedRoot, "dist", "index.d.ts"), "utf8");

	if (!declaration.includes("createWorkflowManager") || !declaration.includes("WorkflowBackendRun") || !declaration.includes("WorkflowStructuredBackendRun")) {
		throw new Error("The packed workflow package is missing its public API declarations.");
	}

	const imported = await import(pathToFileURL(join(installedRoot, "dist", "index.js")).href);

	if (!isCallable(imported.createWorkflowManager) || !isCallable(imported.defineWorkflow)) {
		throw new Error("The clean-installed workflow package is missing its public ESM API.");
	}

	const projectDirectory = join(temporary, "project");
	const approvalDirectory = join(temporary, "approval-state");
	const workflowDirectory = join(projectDirectory, ".agents", "workflows");
	await mkdir(workflowDirectory, { recursive: true });
	await writeFile(join(workflowDirectory, "smoke.mjs"), [
		"export default defineWorkflow({",
		"  name: 'clean-install-smoke',",
		"  description: 'Exercise the packed package with an in-memory backend.',",
		"  async run(input, ctx) {",
		"    const Type = defineWorkflow.schema;",
		"    const report = await ctx.agent(input.prompt, { presetId: 'smoke' });",
		"    const submitted = await ctx.agentStructured({",
		"      inputSchema: Type.Object({ prompt: Type.String() }), input,",
		"      prompt: ({ prompt }) => prompt, outputSchema: Type.Object({ value: Type.String() }),",
		"    });",
		"    return { report, submitted };",
		"  },",
		"});",
	].join("\n"));

	const manager = imported.createWorkflowManager({
		projectDirectory,
		approvalDirectory,
		confirm: async () => true,
		backend: {
			async start(prompt) {
				return { waitForReport: async () => `report: ${prompt}`, cancel: async () => undefined };
			},
			async startStructured(prompt) {
				return { waitForSubmission: async () => ({ kind: "submitted", value: { value: prompt } }), cancel: async () => undefined };
			},
		},
	});

	const beforeApproval = await manager.list();

	if (beforeApproval.state !== "untrusted" || beforeApproval.evaluated) {throw new Error("Clean-installed listing evaluated an untrusted workflow.");}

	await manager.approve();
	const result = await manager.run("clean-install-smoke", { prompt: "standalone" });

	if (result.result?.report !== "report: standalone" || result.result?.submitted?.kind !== "submitted"
		|| result.result.submitted.value?.value !== "standalone") {
		throw new Error("The clean-installed workflow package failed to run through its host backend.");
	}

	for (const internalName of ["importWorkflowModuleSnapshots", "loadTrustedProjectWorkflowDefinitions", "runProjectWorkflow"]) {
		if (internalName in imported) {throw new Error(`The package exposes unchecked internal API ${internalName}.`);}
	}

	process.stdout.write(`Clean-install smoke test passed for ${metadata.name}@${metadata.version}.\n`);
} finally {
	await rm(temporary, { recursive: true, force: true });
}
