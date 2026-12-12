export default defineWorkflow<
	{ path?: string },
	{ lineCountReport: string | null; fileCountReport: string | null }
>({
	name: "project-counts",
	description: "Launch two agents in parallel to count project lines and files, excluding npm-installed dependencies.",
	async run(input, ctx) {
		const projectPath = input?.path?.trim() || ".";
		const exclusion =
			"Count only files belonging to the project. Exclude every node_modules directory (including nested ones) and any npm cache or downloaded dependency contents inside the project. Do not exclude project-owned source, configuration, or lockfiles merely because npm uses them. State the counting method and exclusions clearly, and report a single total.";

		const [lineCountReport, fileCountReport] = await ctx.parallel([
			() =>
				ctx.agent(
					`Count the total number of project lines under ${projectPath}. ${exclusion} Define whether blank lines are included and use a consistent method. Return the numeric total and a brief explanation.`,
					{ presetId: "scout", label: "project line counter" },
				),
			() =>
				ctx.agent(
					`Count the total number of project files under ${projectPath}. ${exclusion} State whether hidden files and generated build output are included, and use a consistent method. Return the numeric total and a brief explanation.`,
					{ presetId: "scout", label: "project file counter" },
				),
		]);

		return { lineCountReport, fileCountReport };
	},
});
