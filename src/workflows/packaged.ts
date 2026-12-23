import { randomUUID } from "node:crypto";
import { link, mkdir, open, readFile, readdir, rename, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { Value } from "typebox/value";

export interface PackagedWorkflow {
	name: string;
	filename: string;
	source: string;
}

export interface WorkflowInstallResult {
	installed: Array<string>;
	updated: Array<string>;
	skipped: Array<string>;
}

const PACKAGED_WORKFLOW_FILES = ["repo-tour.ts", "web-research.ts"] as const;
const PACKAGED_WORKFLOWS_DIRECTORY = fileURLToPath(new URL("../../examples/workflows/", import.meta.url));
const WORKFLOW_INSTALL_DIRECTORY_NAME = "durable-subagents-pi-extension";
const NODE_ERROR_SCHEMA = Type.Object({ code: Type.String() });

/** Read the workflow sources shipped with this extension package. */
export async function loadPackagedWorkflows(directory = PACKAGED_WORKFLOWS_DIRECTORY): Promise<Array<PackagedWorkflow>> {
	const availableFiles = new Set(await readdir(directory));
	const workflows: Array<PackagedWorkflow> = [];

	for (const filename of PACKAGED_WORKFLOW_FILES) {
		if (!availableFiles.has(filename)) {continue;}

		const source = await readFile(join(directory, filename), "utf8");
		const name = basename(filename, ".ts");
		workflows.push({ name, filename, source });
	}

	return workflows;
}

/** Install or refresh packaged workflow copies in the namespaced user-global workflow library. */
export async function installPackagedWorkflows(
	agentDirectory: string,
	workflows: ReadonlyArray<PackagedWorkflow>,
): Promise<WorkflowInstallResult> {
	const installDirectory = join(agentDirectory, "workflows", WORKFLOW_INSTALL_DIRECTORY_NAME);
	await mkdir(installDirectory, { recursive: true });
	const installed: Array<string> = [];
	const updated: Array<string> = [];
	const skipped: Array<string> = [];

	for (const workflow of workflows) {
		const temporaryFile = join(installDirectory, `.${workflow.filename}-${randomUUID()}.tmp`);
		const destination = join(installDirectory, workflow.filename);
		let staged = false;

		try {
			const handle = await open(temporaryFile, "wx");
			staged = true;

			try {await handle.writeFile(workflow.source, "utf8");}
			finally {await handle.close();}

			try {
				await link(temporaryFile, destination);
				installed.push(workflow.name);
			} catch (error) {
				if (Value.Check(NODE_ERROR_SCHEMA, error) && error.code === "EEXIST") {
					await rename(temporaryFile, destination);
					updated.push(workflow.name);
				} else {throw error;}
			}
		} finally {
			if (staged) {await unlink(temporaryFile).catch(() => undefined);}
		}
	}

	return { installed, updated, skipped };
}
