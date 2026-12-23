import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { lstat, readFile, readlink, writeFile, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { bumpVersion, commandInvocation, compareVersions, hasTrackedWorktreeChanges, parseAssessment, releaseTag, validateReleaseInput, versionSatisfiesRange, type PackageAssessment } from "../../scripts/release/logic.ts";

const execFile = promisify(execFileCallback);
type PackageInfo = { name: string; version: string; dir: string; private: boolean; root: boolean; latest: string | null };
const repoPath = (...segments: Array<string>): string => join(...segments).replaceAll("\\", "/");
const gates = [
	["npm", ["run", "typecheck"]], ["npm", ["run", "lint"]], ["npm", ["test"]],
	["npm", ["run", "check:runtime-package"]], ["npm", ["run", "check:workflows-package"]],
	["npm", ["run", "check:tools-package"]], ["npm", ["pack", "--dry-run"]],
] as const;

async function command(cmd: string, args: string[], cwd = process.cwd()): Promise<string> {
	try {
		const invocation = commandInvocation(cmd, process.platform);
		const result = await execFile(invocation.executable, args, { cwd, maxBuffer: 8 * 1024 * 1024, encoding: "utf8", shell: invocation.shell });
		return result.stdout.trim();
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(`${cmd} ${args.join(" ")} failed: ${detail}`);
	}
}

async function optionalNpmVersion(spec: string): Promise<string | null> {
	try {
		const output = await command("npm", ["view", spec, "version", "--json"]);
		const value = JSON.parse(output) as unknown;
		if (typeof value !== "string" || !/^\d+\.\d+\.\d+$/.test(value)) throw new Error(`Unexpected npm registry response for ${spec}: ${output}`);
		return value;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (/E404|404 Not Found|is not in this registry|No match found for version/i.test(message)) return null;
		throw new Error(`Cannot establish npm state for ${spec}; stopping instead of treating an unknown response as unpublished. ${message}`);
	}
}

function workspacePath(path: string): string {
	if (typeof path !== "string" || path.includes("*") || path.startsWith("/") || path.startsWith("\\\\") || /^[A-Za-z]:/.test(path) || path.split(/[\\/]/).some((part) => part === ".." || part === ".")) throw new Error(`Unsupported or unsafe workspace path: ${String(path)}`);

	return path;
}

async function packages(): Promise<PackageInfo[]> {
	const root = JSON.parse(await readFile("package.json", "utf8")) as { name: string; version: string; workspaces: string[]; private?: boolean };
	if (!Array.isArray(root.workspaces)) throw new Error("Root package workspaces must be an explicit list of paths.");
	const dirs = root.workspaces.map(workspacePath);
	const records: PackageInfo[] = [{ name: root.name, version: root.version, dir: ".", private: Boolean(root.private), root: true, latest: null }];
	for (const dir of dirs) {
		const manifest = JSON.parse(await readFile(join(dir, "package.json"), "utf8")) as { name: string; version: string; private?: boolean };
		records.push({ name: manifest.name, version: manifest.version, dir, private: Boolean(manifest.private), root: false, latest: null });
	}
	return records.filter((item) => item.root || !item.private);
}

function formatNotes(notes: PackageAssessment["notes"]): string {
	const categories = ["Added", "Changed", "Fixed", "Breaking changes"] as const;
	return categories.flatMap((category) => {
		const rows = notes.filter((note) => note.category === category);
		return rows.length ? [`### ${category}`, "", ...rows.map(({ text }) => `- ${text}`), ""] : [];
	}).join("\n");
}

function prependChangelog(existing: string, version: string, notes: PackageAssessment["notes"], root: boolean, date: string): string {
	const heading = root ? `## [${version}] - ${date}` : `## ${version}`;
	const body = root ? formatNotes(notes) : notes.map(({ text }) => `- ${text}`).join("\n") + "\n\n";
	const firstNewline = existing.indexOf("\n");
	if (firstNewline < 0 || !existing.startsWith("# Changelog")) throw new Error("Unrecognized changelog format; refusing to overwrite it.");
	return `${existing.slice(0, firstNewline + 1)}\n${heading}\n\n${body}${existing.slice(firstNewline + 1).replace(/^\n+/, "")}`;
}

async function gitStatus(): Promise<string> {
	return command("git", ["status", "--porcelain", "--untracked-files=all"]);
}

async function snapshotUntracked(paths: Array<string>): Promise<string> {
	const records = await Promise.all(paths.map(async (path) => {
		const details = await lstat(path);
		const content = details.isSymbolicLink() ? await readlink(path) : await readFile(path);
		const digest = createHash("sha256").update(content).digest("hex");
		return { path, digest, symbolicLink: details.isSymbolicLink() };
	}));

	return JSON.stringify(records.sort((left, right) => left.path.localeCompare(right.path)));
}

async function prepare(input: { action: "prepare"; requestOneZero?: true }, callAgent: (prompt: string, options: { label: string }) => Promise<string | null>): Promise<Record<string, unknown>> {
	const branch = await command("git", ["branch", "--show-current"]);
	if (branch !== "main") throw new Error(`Release preparation requires the verified main branch; current branch is ${branch || "detached"}.`);
	const initialStatus = await gitStatus();
	const trackedChanges = initialStatus.split("\n").filter((line) => line && !line.startsWith("??"));
	if (trackedChanges.length) throw new Error("Tracked changes exist; refusing to prepare over user work.");
	const untracked = initialStatus.split("\n").filter((line) => line.startsWith("?? ")).map((line) => line.slice(3));
	const initialUntrackedSnapshot = await snapshotUntracked(untracked);
	const remote = await command("git", ["remote", "get-url", "origin"]);
	if (!remote) throw new Error("origin remote is not configured.");
	const repository = JSON.parse(await command("gh", ["repo", "view", "--json", "defaultBranchRef,nameWithOwner,url"])) as { defaultBranchRef?: { name?: string }; nameWithOwner?: string; url?: string };
	if (repository.defaultBranchRef?.name !== "main") throw new Error(`Verified GitHub default branch is ${repository.defaultBranchRef?.name ?? "unknown"}, not main.`);
	const normalizedRemote = remote.replace(/^git@github\.com:/i, "https://github.com/").replace(/\.git$/i, "").replace(/\/$/, "").toLowerCase();
	if (!repository.url || normalizedRemote !== repository.url.replace(/\/$/, "").toLowerCase()) throw new Error("origin remote does not match the repository reported by GitHub CLI.");
	await command("git", ["fetch", "origin", "main", "--tags"]);
	const headBefore = await command("git", ["rev-parse", "HEAD"]);
	const remoteHead = await command("git", ["rev-parse", "origin/main"]);
	const ancestor = await execFile("git", ["merge-base", "--is-ancestor", "HEAD", "origin/main"], { encoding: "utf8" }).then(() => true, () => false);
	if (!ancestor) throw new Error("Local main is ahead of or diverged from origin/main; refusing to rewrite or discard commits.");
	if (headBefore !== remoteHead) await command("git", ["merge", "--ff-only", "origin/main"]);
	const preparationBase = await command("git", ["rev-parse", "HEAD"]);
	if (untracked.some((path) => path === "package-lock.json" || /(^|\/)package\.json$|(^|\/)CHANGELOG\.md$/.test(path))) {
		throw new Error(`Untracked release manifest/changelog paths are ambiguous and cannot safely be excluded: ${untracked.join(", ")}`);
	}
	const baseTag = (await command("git", ["tag", "--merged", "origin/main", "--list", "v[0-9]*", "--sort=-version:refname"]))
		.split("\n")
		.find((tag) => /^v\d+\.\d+\.\d+$/.test(tag));
	if (!baseTag) throw new Error("No merged stable v* release tag found; release baseline is ambiguous.");
	const baselineCommit = await command("git", ["rev-parse", `${baseTag}^{commit}`]);
	const releaseInfo = await command("gh", ["release", "list", "--limit", "50", "--json", "tagName,name"]);
	const releases = JSON.parse(releaseInfo) as Array<{ tagName: string; name: string }>;
	const packageList = await packages();
	for (const item of packageList) {
		item.latest = await optionalNpmVersion(`${item.name}@latest`);
		const publishedCurrent = await optionalNpmVersion(`${item.name}@${item.version}`);
		if (publishedCurrent !== item.version) throw new Error(`Manifest version ${item.name}@${item.version} is not present on npm; release state is inconsistent.`);
		if (item.latest && compareVersions(item.latest, item.version) > 0) throw new Error(`npm latest ${item.name}@${item.latest} is newer than the checkout manifest ${item.version}.`);
	}
	const commitLog = await command("git", ["log", "--format=%h %s", `${baseTag}..HEAD`]);
	const changedPaths = await command("git", ["diff", "--name-only", `${baseTag}..HEAD`]);
	const stat = await command("git", ["diff", "--stat", `${baseTag}..HEAD`]);
	const evidence = JSON.stringify({ baselineTag: baseTag, baselineCommit, currentCommit: preparationBase, commitLog, changedPaths: changedPaths.split("\n").filter(Boolean), diffStat: stat, manifests: packageList.map(({ name, version, dir, latest }) => ({ name, version, dir, latest })), latestGitHubReleases: releases.slice(0, 10), untrackedPathsPreservedAndNeverStaged: untracked }, null, 2);
	const prompt = `You are analyzing a release candidate for this repository. Inspect the complete source and public-facing changes since baseline ${baseTag} (${baselineCommit}) through HEAD; use the repository tools as needed, including relevant diffs, manifests, tests, and public declarations. Evidence summary follows:\n${evidence}\n\nReturn ONLY strict JSON (no fences/prose) exactly shaped as {"packages":[{"name":"exact manifest name","changed":true,"impact":"patch|substantial|breaking","notes":[{"category":"Added|Changed|Fixed|Breaking changes","text":"single-line user-facing release note"}]}]}. Include exactly one row for every listed publishable package in the supplied order. Root package is always changed. For unaffected workspaces use changed:false, impact:"none", notes:[]. Use patch for small/backward-compatible changes. Use substantial for meaningful new user-facing capability; classify breaking only for an incompatible public API or consumer contract and identify it precisely in notes. Release policy is applied by workflow code: PATCH by default, MINOR for substantial capability or breaking changes while 0.x, and 1.0.0 only on an explicit user request. For every changed package provide one or more concise accurate notes. Assess artifact/consumer-visible changes, not merely repository activity. Be conservative: if impact or notes cannot be established confidently, return an explanatory non-JSON report instead of guessing. Do not edit files or run release commands.`;
	const agentReport = await callAgent(prompt, { label: "release impact and notes" });
	if (agentReport === null) throw new Error("Release analysis agent returned no report; no release files were changed.");
	const postAgentStatus = (await gitStatus()).split("\n").filter(Boolean);
	if (postAgentStatus.some((line) => !line.startsWith("?? ")) || JSON.stringify(postAgentStatus.filter((line) => line.startsWith("?? ")).map((line) => line.slice(3)).sort()) !== JSON.stringify([...untracked].sort()) || await snapshotUntracked(untracked) !== initialUntrackedSnapshot) throw new Error("The analysis agent modified tracked or untracked user files; stopping without overwriting them.");
	if (await command("git", ["branch", "--show-current"]) !== "main" || await command("git", ["rev-parse", "HEAD"]) !== preparationBase || await command("git", ["rev-parse", "origin/main"]) !== preparationBase) throw new Error("The analysis agent changed the checkout or release base; stopping before file mutation.");
	const assessments = parseAssessment(agentReport, packageList.map(({ name, root }) => ({ name, root })));
	const releaseItems = packageList.map((info) => ({ info, assessment: assessments.find((row) => row.name === info.name)! })).filter(({ info, assessment }) => info.root || assessment.changed);
	const targets = releaseItems.map(({ info, assessment }) => {
		const version = bumpVersion(info.version, assessment.impact as Exclude<PackageAssessment["impact"], "none">, info.root && input.requestOneZero === true);
		return { ...info, assessment, target: version };
	});
	for (const item of targets) {
		if (await optionalNpmVersion(`${item.name}@${item.target}`)) throw new Error(`Target npm version already exists: ${item.name}@${item.target}.`);
		if (item.root) {
			if ((await command("git", ["tag", "--list", releaseTag(item.target)])).trim()) throw new Error(`Release tag already exists locally: ${releaseTag(item.target)}.`);
			if ((await command("git", ["ls-remote", "--tags", "origin", `refs/tags/${releaseTag(item.target)}`])).trim()) throw new Error(`Release tag already exists remotely: ${releaseTag(item.target)}.`);
		}
	}
	const releasePaths: string[] = [];
	const date = new Date().toISOString().slice(0, 10);
	const rootManifest = JSON.parse(await readFile("package.json", "utf8")) as Record<string, unknown>;
	for (const item of targets.filter(({ root: isRoot }) => !isRoot)) {
		const sections = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
		for (const section of sections) {
			const dependencies = rootManifest[section];
			if (!dependencies || typeof dependencies !== "object" || Array.isArray(dependencies)) continue;
			const dependencyRange = (dependencies as Record<string, unknown>)[item.name];
			if (dependencyRange === undefined) continue;
			if (typeof dependencyRange !== "string") throw new Error(`Root ${section}.${item.name} is not a version range.`);
			const satisfies = versionSatisfiesRange(item.target, dependencyRange);
			if (satisfies === null) throw new Error(`Cannot safely update unsupported root dependency range ${item.name}@${dependencyRange}.`);
			if (!satisfies) {
				const prefix = dependencyRange.startsWith("^") ? "^" : dependencyRange.startsWith("~") ? "~" : dependencyRange.startsWith(">=") ? ">=" : "";
				(dependencies as Record<string, unknown>)[item.name] = `${prefix}${item.target}`;
			}
		}
	}
	for (const item of targets) {
		const manifestPath = item.root ? "package.json" : repoPath(item.dir, "package.json");
		const manifest = item.root ? rootManifest : JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
		manifest.version = item.target;
		await writeFile(manifestPath, `${JSON.stringify(manifest, null, "\t")}\n`);
		releasePaths.push(manifestPath);
		const changelogPath = item.root ? "CHANGELOG.md" : repoPath(item.dir, "CHANGELOG.md");
		const oldChangelog = await readFile(changelogPath, "utf8");
		await writeFile(changelogPath, prependChangelog(oldChangelog, item.target, item.assessment.notes, item.root, date));
		releasePaths.push(changelogPath);
	}
	await command("npm", ["install", "--package-lock-only", "--ignore-scripts"]);
	releasePaths.push("package-lock.json");
	const pathsAfterMutation = (await gitStatus()).split("\n").filter(Boolean);
	const expectedPathSet = new Set(releasePaths);
	const changedFiles = pathsAfterMutation.filter((line) => !line.startsWith("?? ")).map((line) => line.slice(3));
	const currentUntracked = pathsAfterMutation.filter((line) => line.startsWith("?? ")).map((line) => line.slice(3)).sort();
	if (JSON.stringify(currentUntracked) !== JSON.stringify([...untracked].sort()) || await snapshotUntracked(untracked) !== initialUntrackedSnapshot) throw new Error("Untracked user files changed during preparation; stopping before staging.");
	if (changedFiles.some((path) => !expectedPathSet.has(path)) || releasePaths.some((path) => !changedFiles.includes(path))) throw new Error("Manifest/changelog/lockfile mutation escaped the explicit release file allowlist; stopping before staging.");
	const passedGates: Array<string> = [];
	for (const [cmd, args] of gates) {
		await command(cmd, [...args]);
		passedGates.push(`${cmd} ${args.join(" ")} — passed`);
	}
	await command("git", ["diff", "--check"]);
	const latest = await command("git", ["rev-parse", "origin/main"]);
	await command("git", ["fetch", "origin", "main"]);
	const refetched = await command("git", ["rev-parse", "origin/main"]);
	if (latest !== refetched || await command("git", ["rev-parse", "HEAD"]) !== refetched) throw new Error("origin/main advanced during preparation or HEAD is not its latest commit; no release commit was created.");
	await command("git", ["add", "--", ...releasePaths]);
	const staged = (await command("git", ["diff", "--cached", "--name-only"])).split("\n").filter(Boolean).sort();
	if (JSON.stringify(staged) !== JSON.stringify([...releasePaths].sort())) throw new Error("Staged file set differs from explicit release paths; refusing to commit.");
	if ((await command("git", ["diff", "--name-only"])).trim()) throw new Error("Unexpected unstaged tracked changes remain after staging the release paths.");
	const finalUntracked = (await gitStatus()).split("\n").filter((line) => line.startsWith("?? ")).map((line) => line.slice(3)).sort();
	if (JSON.stringify(finalUntracked) !== JSON.stringify([...untracked].sort()) || await snapshotUntracked(untracked) !== initialUntrackedSnapshot) throw new Error("Untracked user files changed during validation; refusing to commit.");
	await command("git", ["diff", "--cached", "--check"]);
	const root = targets.find(({ root: isRoot }) => isRoot)!;
	await command("git", ["commit", "-m", `chore(release): ${releaseTag(root.target)}`]);
	const commitSha = await command("git", ["rev-parse", "HEAD"]);
	const commitFiles = (await command("git", ["diff-tree", "--no-commit-id", "--name-only", "-r", commitSha])).split("\n").filter(Boolean).sort();
	if (JSON.stringify(commitFiles) !== JSON.stringify([...releasePaths].sort())) throw new Error("Release commit contains unexpected paths; publication remains prohibited.");
	const postCommitStatus = (await gitStatus()).split("\n").filter(Boolean);
	if (postCommitStatus.some((line) => !line.startsWith("?? ")) || JSON.stringify(postCommitStatus.filter((line) => line.startsWith("?? ")).map((line) => line.slice(3)).sort()) !== JSON.stringify([...untracked].sort()) || await snapshotUntracked(untracked) !== initialUntrackedSnapshot) throw new Error("The commit hook or workflow left tracked changes or altered untracked user files; publication remains prohibited.");
	return {
		action: "prepared", commitSha, tag: releaseTag(root.target), base: refetched,
		baseline: { tag: baseTag, commit: baselineCommit, recentGitHubReleases: releases.slice(0, 10), commitsSinceBaseline: commitLog, changedPathsSinceBaseline: changedPaths.split("\n").filter(Boolean), diffStat: stat },
		packages: packageList.map((info) => {
			const target = targets.find((row) => row.name === info.name);
			return { name: info.name, oldVersion: info.version, npmLatest: info.latest, newVersion: target?.target ?? null, impact: target?.assessment.impact ?? "none", notes: target?.assessment.notes ?? [] };
		}),
		changedFiles: releasePaths, validation: passedGates,
		untrackedPreserved: untracked, publishApprovalRequired: true,
		message: "Local release commit created. Show this complete report, then pause. Do not publish without a separate explicit yes and this exact commit SHA.",
	};
}

async function publish(input: { action: "publish"; approved: true; commitSha: string }): Promise<Record<string, unknown>> {
	const branch = await command("git", ["branch", "--show-current"]);
	if (branch !== "main") throw new Error("Publishing requires the local main branch.");
	const status = await command("git", ["status", "--porcelain", "--untracked-files=all", "-z"]);
	if (hasTrackedWorktreeChanges(status)) throw new Error("Tracked or staged worktree changes exist; refusing to publish. Untracked files are left untouched.");
	const head = await command("git", ["rev-parse", "HEAD"]);
	if (head !== input.commitSha) throw new Error(`Current commit ${head} does not match the explicitly approved commit ${input.commitSha}.`);
	await command("git", ["fetch", "origin", "main", "--tags"]);
	const remoteHead = await command("git", ["rev-parse", "origin/main"]);
	const parent = (await command("git", ["rev-list", "--parents", "-n", "1", head])).split(" ")[1];
	if (parent !== remoteHead) throw new Error("Approved release commit is not a direct fast-forward child of the freshly fetched origin/main.");
	const manifest = JSON.parse(await readFile("package.json", "utf8")) as { version: string; workspaces: string[] };
	const tag = releaseTag(manifest.version);
	const previousRootManifest = JSON.parse(await command("git", ["show", `${parent}:package.json`])) as { version: string };
	if (manifest.version === previousRootManifest.version) throw new Error("Approved commit does not bump the root release version.");
	if ((await command("git", ["show", "-s", "--format=%s", head])) !== `chore(release): ${tag}`) throw new Error("Approved commit subject does not match the release tag.");
	const commitFiles = (await command("git", ["diff-tree", "--no-commit-id", "--name-only", "-r", head])).split("\n").filter(Boolean);
	const allowedFiles = new Set(["package.json", "CHANGELOG.md", "package-lock.json"]);
	for (const workspace of manifest.workspaces) {
			workspacePath(workspace);
		allowedFiles.add(repoPath(workspace, "package.json"));
		allowedFiles.add(repoPath(workspace, "CHANGELOG.md"));
	}
	if (!commitFiles.includes("package.json") || !commitFiles.includes("CHANGELOG.md") || !commitFiles.includes("package-lock.json") || commitFiles.some((path) => !allowedFiles.has(path))) throw new Error("Approved commit does not contain only the root release files and allowed workspace release files.");
	if ((await command("git", ["ls-remote", "--tags", "origin", `refs/tags/${tag}`])).trim()) throw new Error(`Remote tag ${tag} is no longer available.`);
	const packageList = await packages();
	for (const item of packageList) {
		const path = item.root ? "package.json" : repoPath(item.dir, "package.json");
		const changelogPath = item.root ? "CHANGELOG.md" : repoPath(item.dir, "CHANGELOG.md");
		const previousManifest = JSON.parse(await command("git", ["show", `${parent}:${path}`])) as { version: string };
		const changedManifest = commitFiles.includes(path);
		const changedChangelog = commitFiles.includes(changelogPath);
		if (changedManifest !== changedChangelog || (item.version !== previousManifest.version) !== changedManifest) throw new Error(`Release commit does not consistently pair the manifest and changelog for ${item.name}.`);
		if (item.version !== previousManifest.version && compareVersions(item.version, previousManifest.version) <= 0) throw new Error(`Release version for ${item.name} does not increase monotonically.`);
		const exact = await optionalNpmVersion(`${item.name}@${item.version}`);
		if (item.version === previousManifest.version && exact !== item.version) throw new Error(`Unchanged package ${item.name}@${item.version} is not already published; refusing a workflow that would publish an unaffected package.`);
		if (item.version !== previousManifest.version && exact) throw new Error(`npm version is no longer available: ${item.name}@${item.version}.`);
	}
	const localTag = await command("git", ["tag", "--list", tag]);
	if (localTag) throw new Error(`Local tag ${tag} already exists.`);
	await command("git", ["push", "origin", "HEAD:main"]);
	await command("git", ["tag", "-a", tag, "-m", `Release ${tag}`, head]);
	await command("git", ["push", "origin", tag]);
	const remoteTagRefs = await command("git", ["ls-remote", "--tags", "origin", `refs/tags/${tag}`, `refs/tags/${tag}^{}`]);
	const peeledTagCommit = remoteTagRefs.split("\n").find((line) => line.endsWith(`refs/tags/${tag}^{}`))?.split(/\s+/)[0];
	if (peeledTagCommit !== head) throw new Error("Pushed annotated tag does not resolve to the approved commit; not creating a GitHub Release or dispatching.");
	const pushedHead = await command("git", ["ls-remote", "origin", "refs/heads/main"]);
	if (pushedHead.split(/\s+/)[0] !== head) throw new Error("Remote main is not the approved release commit; not creating a GitHub Release or dispatching.");
	const changelog = await readFile("CHANGELOG.md", "utf8");
	const section = changelog.split(/^## /m).find((part) => part.startsWith(`[${manifest.version}]`));
	if (!section) throw new Error("Release changelog section is missing after commit push; stop before workflow dispatch.");
	const notes = section.replace(/\s+$/, "");
	const notesDirectory = await mkdtemp(join(tmpdir(), `release-notes-${head}-`));
	const notesPath = join(notesDirectory, "release-notes.md");
	try {
		await writeFile(notesPath, notes, { encoding: "utf8", flag: "wx" });
		await command("gh", ["release", "create", tag, "--title", tag, "--notes-file", notesPath]);
	} finally { await rm(notesDirectory, { recursive: true, force: true }); }
	const beforeDispatch = await command("git", ["ls-remote", "origin", "refs/heads/main"]);
	if (beforeDispatch.split(/\s+/)[0] !== head) throw new Error("Remote main moved after the GitHub Release was created; not dispatching.");
	const dispatchedAt = Date.now();
	await command("gh", ["workflow", "run", "Release", "--ref", tag, "--field", `approved_sha=${head}`]);
	let run: { databaseId: number; status: string; conclusion: string | null; url: string; headSha: string } | undefined;
	for (let attempt = 0; attempt < 60; attempt++) {
		const list = JSON.parse(await command("gh", ["run", "list", "--workflow", "Release", "--limit", "20", "--json", "databaseId,status,conclusion,url,headSha,createdAt"])) as Array<{ databaseId: number; status: string; conclusion: string | null; url: string; headSha: string; createdAt: string }>;
		run = list.find((item) => item.headSha === head && Date.parse(item.createdAt) >= dispatchedAt) as typeof run;
		if (run && run.status === "completed") break;
		await new Promise((resolve) => setTimeout(resolve, 10_000));
	}
	if (!run || run.headSha !== head || run.status !== "completed" || run.conclusion !== "success") throw new Error(`Release workflow did not complete successfully for ${head}; inspect GitHub Actions before any retry.`);
	await command("gh", ["run", "watch", String(run.databaseId), "--exit-status"]);
	for (const item of packageList) {
		const published = await optionalNpmVersion(`${item.name}@${item.version}`);
		if (published !== item.version) throw new Error(`Expected published version ${item.name}@${item.version}; registry reports ${published ?? "absent"}. No retry will be attempted.`);
	}
	return { action: "published", commitSha: head, tag, workflowUrl: run.url, conclusion: run.conclusion, packages: packageList.map(({ name, version }) => ({ name, version })), untrackedWorktreeFilesLeftUntouched: true };
}

export default defineWorkflow<unknown, Record<string, unknown>>({
	name: "release",
	description: "Prepare a local release commit or publish an explicitly approved release commit.",
	async run(rawInput, ctx) {
		const input = validateReleaseInput(rawInput);
		if (input.action === "prepare") return prepare(input, (prompt, options) => ctx.agent(prompt, options));
		return publish(input);
	},
});
