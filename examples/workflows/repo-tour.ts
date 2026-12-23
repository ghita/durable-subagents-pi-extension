type RepoTourResult = {
	tour: string | null;
	projectMap: string | null;
	contributorGuide: string | null;
};

const projectMapPrompt = `Create a concise map of the current repository for a developer who is new to it.

Inspect the repository's documentation, manifests, and source tree. Explain what the project does, identify its language/framework and important entry points or directories, and describe the main architecture or flow when the files make that clear. Cite relevant repository-relative file paths for each important claim. Distinguish evidence from inference, and say when something cannot be determined. Do not modify files, run destructive commands, or include generated/vendor directories in the tour.`;

const contributorGuidePrompt = `Prepare the practical getting-started notes for a developer new to the current repository.

Inspect the repository's README, package/build/test configuration, contribution documentation, and CI configuration where available. Report the exact commands for setup, tests, lint, typecheck, and build that are documented or configured; mention which files establish each command. Point to the most relevant test locations and any notable development prerequisites. Do not claim a command was run unless you actually ran it. If a command or detail is not documented, say so instead of guessing. Do not modify files or run destructive commands.`;

export default defineWorkflow<undefined, RepoTourResult>({
	name: "repo-tour",
	description: "Give a newcomer a concise, evidence-backed tour of this repository and its development commands.",
	async run(_input, ctx) {
		ctx.phase("Mapping the repository");
		ctx.log("Reading project structure and developer instructions.");

		const [projectMap, contributorGuide] = await ctx.parallel([
			() => ctx.agent(projectMapPrompt),
			() => ctx.agent(contributorGuidePrompt),
		]);

		if (projectMap === null && contributorGuide === null) {
			return { tour: null, projectMap, contributorGuide };
		}

		ctx.phase("Preparing your project tour");
		ctx.log("Combining the repository map and getting-started notes.");

		const tour = await ctx.agent(`Create a concise, useful onboarding tour for a developer who is new to this repository. Use only the evidence in the reports below. Cite repository-relative file paths, preserve exact commands, distinguish facts from inferences, and call out missing or uncertain information. Do not invent details or claim commands were run. Organize the tour under these headings: What this project is; How it is organized; Getting started; Tests and checks; Where to look next. Keep it focused and avoid repeating the same detail.

PROJECT MAP REPORT
${projectMap ?? "No project map report was returned."}

CONTRIBUTOR GUIDE REPORT
${contributorGuide ?? "No contributor guide report was returned."}`);

		return { tour, projectMap, contributorGuide };
	},
});
