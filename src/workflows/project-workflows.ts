import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { getWorkflowHelp } from "./execution.ts";
import { createWorkflowManager, defineWorkflow, loadWorkflowDefinitionsFromDirectory } from "@ghita-m/agent-workflows";
import type { WorkflowContext, WorkflowAgentOptions, WorkflowDefinition, WorkflowListEntry } from "@ghita-m/agent-workflows";

export { defineWorkflow };

export type { WorkflowContext, WorkflowAgentOptions, WorkflowDefinition };

export interface ProjectWorkflowContext {
	cwd: string;
	hasUI: boolean;
	ui: {
		notify(message: string, level?: "info" | "warning" | "error"): void;
		confirm?(title: string, message: string): Promise<boolean>;
	};
}

function projectManager(context: ProjectWorkflowContext, approvalDirectory = getAgentDir()) {
	return createWorkflowManager({
		projectDirectory: context.cwd,
		approvalDirectory,
		confirm: async ({ title, message }) => {
			if (!context.hasUI || context.ui.confirm === undefined) {return false;}

			return context.ui.confirm(title, message);
		},
	});
}

function formatFiles(files: ReadonlyArray<string>): Array<string> {
	return files.map((file) => `  ${file}`);
}

function formatListingWorkflows(workflows: ReadonlyArray<WorkflowListEntry>): Array<string> {
	return workflows.map((workflow) => `  ${workflow.name} — ${workflow.description} (${workflow.file})`);
}

async function inspectWorkflows(
	context: ProjectWorkflowContext,
	approvalDirectory: string,
	globalWorkflowDirectory: string,
): Promise<string> {
	const listing = await projectManager(context, approvalDirectory).list();

	const lines = [
		`Project workflow folder: ${listing.workflowDirectory}`,
		`Trust state: ${listing.state}`,
		"Supported workflow files:",
		...(listing.files.length === 0 ? ["  (none found)"] : formatFiles(listing.files)),
	];

	if (listing.state === "blocked") {
		lines.push("", "No workflow module was evaluated. This folder is blocked; run /agents workflows approve to trust it again.");
	} else if (listing.state === "untrusted") {
		lines.push("", "No workflow module was evaluated. Run /agents workflows approve to trust this folder, including future additions and changes.");
	} else if (listing.files.length > 0) {
		lines.push("", "Available trusted workflow definitions:");

		if (listing.workflows.length === 0) {lines.push("  (no defineWorkflow definitions found)");}
		else {lines.push(...formatListingWorkflows(listing.workflows));}

		for (const error of listing.errors) {lines.push(`  Error: ${error}`);}
	}

	try {
		const globalWorkflows = await loadWorkflowDefinitionsFromDirectory(globalWorkflowDirectory);
		const localNames = new Set(listing.state === "trusted" ? listing.workflows.map(({ name }) => name) : []);
		const availableGlobal = globalWorkflows.filter(({ name }) => !localNames.has(name));
		lines.push("", "Available user-global workflows:");

		if (availableGlobal.length === 0) {lines.push("  (none found)");}
		else {lines.push(...availableGlobal.map(({ name, description }) => `  ${name} — ${description} (user-global)`));}
	} catch (error) {
		lines.push("", `Unable to list user-global workflows: ${error instanceof Error ? error.message : String(error)}`);
	}

	return lines.join("\n");
}

async function approveWorkflows(context: ProjectWorkflowContext, approvalDirectory: string): Promise<string> {
	if (!context.hasUI || context.ui.confirm === undefined) {
		return "Workflow folder trust requires an interactive confirmation. Run /agents workflows approve in Pi with UI enabled.";
	}

	const result = await projectManager(context, approvalDirectory).approve();

	if (!result.confirmed) {return "Project workflow folder trust was not changed.";}

	return `Trusted project workflow folder ${result.workflowDirectory}, including future changes. Use /agents workflows block to disable it or reset to clear its trust state.`;
}

/** Return completions for the workflow folder control commands. */
export function getProjectWorkflowCompletions(prefix: string): Array<{ value: string; label: string }> | null {
	const tail = prefix.slice("workflows".length).trimStart();
	const options = ["list", "approve", "block", "reset", "run", "help"];
	const matches = options.filter((option) => option.startsWith(tail));

	return matches.length === 0 ? null : matches.map((option) => ({ value: `workflows ${option}`, label: option }));
}

/** Handle project workflow listing and trust controls using the standalone package's shared state. */
export async function handleProjectWorkflows(
	args: string,
	context: ProjectWorkflowContext,
	approvalDirectory = getAgentDir(),
	globalWorkflowDirectory = join(approvalDirectory, "workflows"),
): Promise<string> {
	const action = args.trim() || "list";

	if (action === "help") {return getWorkflowHelp();}

	if (action !== "list" && action !== "approve" && action !== "block" && action !== "reset") {
		throw new Error("Usage: /agents workflows [list|approve|block|reset|help]");
	}

	const manager = projectManager(context, approvalDirectory);

	if (action === "approve") {return approveWorkflows(context, approvalDirectory);}

	if (action === "block") {
		const result = await manager.block();

		return `Blocked project workflow folder ${result.workflowDirectory}. No workflow modules will be evaluated or run until you approve the folder again or reset its state.`;
	}

	if (action === "reset") {
		const result = await manager.reset();

		return `Reset project workflow trust for ${result.workflowDirectory}. Approval is required before any workflow module can be evaluated or run.`;
	}

	return inspectWorkflows(context, approvalDirectory, globalWorkflowDirectory);
}
