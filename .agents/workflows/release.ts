import { execFile as execFileCallback } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { commandInvocation, compareVersions, matchesReleaseStatus, parseAssessment, releaseTag, validateReleaseInput, validateWorkspaceDependencyVersions, type PackageAssessment } from "../../scripts/release/logic.ts";

const execFile = promisify(execFileCallback);
const lockPath = "package-lock.json";
const remoteMain = "origin/main";
type Agent = (prompt: string, options: { label: string }) => Promise<string | null>;
type Manifest = { name: string; version: string; private?: boolean; workspaces?: string[] };
type PackageInfo = Manifest & { dir: string; root: boolean; manifestPath: string; changelogPath: string };
type PackagePlan = PackageInfo & PackageAssessment;
type ReleaseTarget = PackagePlan & { targetVersion: string };

async function run(command: string, ...args: string[]) {
	const { executable, shell } = commandInvocation(command, process.platform);
	return (await execFile(executable, args, { shell, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 })).stdout.trimEnd();
}

const git = (...args: string[]) => run("git", ...args);
const status = () => git("status", "--porcelain", "-z", "--untracked-files=all", "--no-renames");
const head = () => git("rev-parse", "HEAD");
const onMain = async () => await git("branch", "--show-current") === "main";
const json = async <T>(path: string) => JSON.parse(await readFile(path, "utf8")) as T;
const samePaths = (actual: Array<string>, expected: Array<string>) => JSON.stringify(actual.sort()) === JSON.stringify([...expected].sort());

/** Reject local work that could be accidentally staged or published. */
async function requireCleanMain() {
	if (await status() || !await onMain()) throw new Error("Release requires a clean main branch, including no untracked files.");
}

/** Verify that GitHub CLI and origin identify the same repository with main as its default branch. */
async function verifyRepository(): Promise<string> {
	const origin = (await git("remote", "get-url", "origin")).replace(/^git@github\.com:/i, "https://github.com/").replace(/\.git$/i, "");
	const repo = JSON.parse(await run("gh", "repo", "view", "--json", "nameWithOwner,url,defaultBranchRef")) as { nameWithOwner: string; url: string; defaultBranchRef: { name: string } };
	if (origin.toLowerCase() !== repo.url.toLowerCase() || repo.defaultBranchRef.name !== "main") throw new Error("Expected origin to match the GitHub repository with default branch main.");
	return repo.nameWithOwner;
}

/** Read the root and workspace manifests, rejecting paths that could escape the repository. */
async function discoverPackages(): Promise<Array<PackageInfo>> {
	const root = await json<Manifest>("package.json");
	if (!Array.isArray(root.workspaces)) throw new Error("Expected explicit workspace paths.");
	return Promise.all(["", ...root.workspaces].map(async (dir, i) => {
		if (i && !/^[\w-]+(?:\/[\w-]+)*$/.test(dir)) throw new Error(`Unsupported workspace path: ${dir}`);
		const prefix = dir ? `${dir}/` : "";
		const manifestPath = `${prefix}package.json`, changelogPath = `${prefix}CHANGELOG.md`;
		return { ...(i ? await json<Manifest>(manifestPath) : root), dir, root: i === 0, manifestPath, changelogPath };
	}));
}

/** Render a release template, call its agent, and reject empty reports. */
async function askAgent(agent: Agent, templateName: string, label: string, context: object): Promise<string> {
	const template = await readFile(`.agents/prompts/release/${templateName}.md`, "utf8");
	const report = await agent(template.replace("{{CONTEXT}}", () => JSON.stringify(context, null, 2)), { label });
	if (!report) throw new Error(`No agent report: ${label}`);
	return report;
}

/** Fetch release evidence and require the clean local main to equal freshly fetched origin/main. */
async function releaseBaseline(): Promise<{ base: string; tag: string; commit: string }> {
	await git("fetch", "origin", "main", "--tags");
	const base = await head();
	if (base !== await git("rev-parse", remoteMain)) throw new Error("Sync main with origin/main before preparing a release.");
	const tag = (await git("tag", "--merged", base, "--sort=-version:refname")).split("\n").find((value) => /^v\d+\.\d+\.\d+$/.test(value));
	if (!tag) throw new Error("No merged stable release tag found.");
	return { base, tag, commit: await git("rev-parse", `${tag}^{commit}`) };
}

/** Ask package agents in parallel to assess their baseline diff and validate their proposed versions. */
async function assessPackages(agent: Agent, packages: Array<PackageInfo>, baseline: { base: string; tag: string; commit: string }, requestOneZero: boolean): Promise<Array<PackagePlan>> {
	return Promise.all(packages.map(async (pkg) => {
		const assessment = parseAssessment(await askAgent(agent, "assess-package", `Assess ${pkg.name}`, {
			package: pkg, baselineTag: baseline.tag, baselineCommit: baseline.commit, currentCommit: baseline.base, requestOneZero: pkg.root && requestOneZero,
		}), pkg);
		const targetVersion = assessment.targetVersion;
		if (targetVersion && compareVersions(targetVersion, pkg.version) <= 0) throw new Error(`Version must increase for ${pkg.name}.`);
		if (pkg.root && (targetVersion === "1.0.0") !== requestOneZero) throw new Error("Root 1.0.0 requires an explicit request and must be used when requested.");
		return { ...pkg, ...assessment };
	}));
}

/** Confirm a phase changed exactly the allowed files without moving the base commit. */
async function verifyPhase(base: string, paths: Array<string> = []) {
	if (paths.length ? !matchesReleaseStatus(await status(), paths) : Boolean(await status())) throw new Error("Unexpected worktree changes.");
	if (!await onMain() || await head() !== base || await git("rev-parse", remoteMain) !== base) throw new Error("Checkout or origin/main changed during release preparation.");
}

/** Apply package edits concurrently, update the shared lockfile once, then verify release outputs. */
async function updateReleaseFiles(agent: Agent, base: string, targets: Array<ReleaseTarget>, packages: Array<PackageInfo>, date: string) {
	const [root] = targets;
	const targetVersions = new Map(targets.map(({ name, targetVersion }) => [name, targetVersion]));
	const workspaceVersions = packages.filter((pkg) => !pkg.root).map(({ name, dir: path, version }) => ({ name, path, version: targetVersions.get(name) ?? version }));
	const packagePaths = targets.flatMap(({ manifestPath, changelogPath }) => [manifestPath, changelogPath]);
	const changedFiles = [...packagePaths, lockPath];
	const edits = await Promise.allSettled(targets.map((item) => askAgent(agent, "update-package", `Update ${item.name}`, {
		...item, currentVersion: item.version, changelogDate: date, workspaceVersions: item.root ? workspaceVersions : [],
	})));
	for (const edit of edits) if (edit.status === "rejected") throw edit.reason;
	await verifyPhase(base, packagePaths);
	validateWorkspaceDependencyVersions(await json<unknown>(root.manifestPath), workspaceVersions);
	await askAgent(agent, "update-lockfile", "Update lockfile", { path: lockPath, rootVersion: root.targetVersion, workspaceVersions });
	await verifyPhase(base, changedFiles);
	const lock = await json<{ version: string; packages: Record<string, { version: string }> }>(lockPath);
	if (lock.version !== root.targetVersion) throw new Error("Incorrect root lockfile version.");
	for (const item of targets) {
		const heading = item.root ? `## [${item.targetVersion}] - ${date}` : `## ${item.targetVersion}`;
		if ((await json<Manifest>(item.manifestPath)).version !== item.targetVersion || lock.packages[item.dir]?.version !== item.targetVersion || !(await readFile(item.changelogPath, "utf8")).split(/\r?\n/).includes(heading)) throw new Error(`Invalid release files for ${item.manifestPath}.`);
	}
	return { root, changedFiles };
}

/** Run the single release gate, stage only release files, and create the local release commit. */
async function commitRelease(base: string, tag: string, changedFiles: Array<string>): Promise<string> {
	await run("npm", "run", "check:release");
	await git("fetch", "origin", "main");
	if (await git("rev-parse", remoteMain) !== base || await head() !== base) throw new Error("The release base changed during validation; no release commit was created.");
	await git("add", "--", ...changedFiles);
	if (!matchesReleaseStatus(await status(), changedFiles, "M ")) throw new Error("Only release files may be staged.");
	await git("diff", "--cached", "--check");
	await git("commit", "-m", `chore(release): ${tag}`);
	const commit = await head();
	if (await status() || !samePaths((await git("diff", "--name-only", base, commit)).split("\n"), changedFiles)) throw new Error("Unexpected state after release commit; do not publish.");
	return commit;
}

/** Prepare the release plan, delegate package work, validate it, and create a local commit. */
async function prepare(requestOneZero: boolean, agent: Agent) {
	await requireCleanMain();
	await verifyRepository();
	const baseline = await releaseBaseline();
	const packages = await discoverPackages();
	const candidates = packages.filter((pkg) => pkg.root || !pkg.private);
	const plans = await assessPackages(agent, candidates, baseline, requestOneZero);
	await verifyPhase(baseline.base);
	const targets = plans.filter((pkg): pkg is ReleaseTarget => pkg.targetVersion !== null);
	const [root] = targets;
	if (!root?.root) throw new Error("Missing root release version.");
	const tag = releaseTag(root.targetVersion);
	if (await git("ls-remote", "--tags", "origin", `refs/tags/${tag}`)) throw new Error(`Remote tag ${tag} already exists.`);
	const { changedFiles } = await updateReleaseFiles(agent, baseline.base, targets, packages, new Date().toISOString().slice(0, 10));
	const commitSha = await commitRelease(baseline.base, tag, changedFiles);
	return {
		action: "prepared", commitSha, tag, base: baseline.base, baselineTag: baseline.tag, changedFiles,
		validation: "check:release passed",
		packages: plans.map(({ name, version: oldVersion, targetVersion: newVersion, impact, notes }) => ({ name, oldVersion, newVersion, impact, notes })),
		publishApprovalRequired: true,
	};
}

/** Verify that the exact approved commit contains only valid release changes and return its publication plan. */
async function approvedRelease(commitSha: string) {
	await requireCleanMain();
	if (await head() !== commitSha) throw new Error("HEAD is not the approved commit.");
	const repo = await verifyRepository();
	await git("fetch", "origin", "main");
	const base = await git("rev-parse", remoteMain);
	if (await git("show", "-s", "--format=%P", commitSha) !== base) throw new Error("Approved commit must be a direct child of origin/main.");
	const [root, ...workspaces] = await discoverPackages();
	const tag = releaseTag(root.version);
	if (await git("show", "-s", "--format=%s", commitSha) !== `chore(release): ${tag}`) throw new Error("Unexpected release commit subject.");
	const commitFiles = (await git("diff", "--name-only", base, commitSha)).split("\n");
	const expected = [lockPath];
	for (const item of [root, ...workspaces.filter((pkg) => !pkg.private)]) {
		const previous = JSON.parse(await git("show", `${base}:${item.manifestPath}`)) as Manifest;
		const bump = compareVersions(item.version, previous.version);
		if (bump < 0 || (item.root && !bump)) throw new Error(`Invalid release version for ${item.name}.`);
		if (bump) expected.push(item.manifestPath, item.changelogPath);
	}
	if (!samePaths(commitFiles, expected)) throw new Error("Approved commit contains unexpected release files.");
	if (await git("ls-remote", "--tags", "origin", `refs/tags/${tag}`)) throw new Error(`Remote tag ${tag} already exists.`);
	const notes = (await git("show", `${commitSha}:CHANGELOG.md`)).split(/^## /m).find((section) => section.startsWith(`[${root.version}]`));
	if (!notes) throw new Error("Missing release changelog section.");
	return { base, root, workspaces, tag, notes, repo };
}

/** Push the approved commit, create and verify its GitHub Release, then dispatch and watch publishing. */
async function publishRelease(commitSha: string, release: Awaited<ReturnType<typeof approvedRelease>>) {
	const gh = (...args: string[]) => run("gh", ...args, "--repo", release.repo);
	await git("push", "origin", `${commitSha}:refs/heads/main`);
	await gh("release", "create", release.tag, "--target", commitSha, "--title", release.tag, "--notes", release.notes.trimEnd());
	const resolve = (ref: string) => gh("api", `repos/${release.repo}/commits/${ref}`, "--jq", ".sha");
	if (await resolve(`tags/${release.tag}`) !== commitSha || await resolve("heads/main") !== commitSha) throw new Error("Remote tag or main does not match the approved commit; not dispatching.");
	const dispatch = await gh("workflow", "run", "release.yml", "--ref", release.tag, "-f", `approved_sha=${commitSha}`);
	const runId = /\/actions\/runs\/(\d+)/.exec(dispatch)?.[1];
	if (!runId) throw new Error("Dispatch returned no run URL. Inspect GitHub Actions before any retry.");
	if (await gh("run", "view", runId, "--json", "headSha", "--jq", ".headSha") !== commitSha) throw new Error("Dispatched run does not match the approved commit.");
	await gh("run", "watch", runId, "--compact", "--interval", "10", "--exit-status");
	return { action: "published", commitSha, tag: release.tag, workflowUrl: `https://github.com/${release.repo}/actions/runs/${runId}`, conclusion: "success" };
}

/** Publish only after validating the exact user-approved release commit. */
async function publish(commitSha: string) {
	return publishRelease(commitSha, await approvedRelease(commitSha));
}

export default defineWorkflow<unknown, Record<string, unknown>>({
	name: "release",
	description: "Prepare a local release commit or publish an explicitly approved release commit.",
	async run(rawInput, ctx) {
		const input = validateReleaseInput(rawInput);
		return input.action === "prepare" ? prepare(input.requestOneZero === true, (prompt, options) => ctx.agent(prompt, options)) : publish(input.commitSha);
	},
});
