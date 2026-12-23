/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unsafe-dictionary-type, quality/no-unsafe-dictionary-type, typescript/no-unsafe-type-assertion -- SAFETY: Workflow arguments and model reports arrive as unknown JSON; the runtime checks below validate the exact required fields before using them. */

export type ReleaseImpact = "none" | "patch" | "substantial" | "breaking";

export type NoteCategory = "Added" | "Changed" | "Fixed" | "Breaking changes";

export type PrepareReleaseInput = { action: "prepare"; requestOneZero?: true };

export type CommandInvocation = { executable: string; shell: boolean };

export function commandInvocation(command: string, platform: string): CommandInvocation {
	const windowsNpm = command === "npm" && platform === "win32";

	return { executable: windowsNpm ? "npm.cmd" : command, shell: windowsNpm };
}

export function matchesReleaseStatus(status: string, paths: Array<string>, mode: " M" | "M " = " M"): boolean {
	return JSON.stringify(status.split("\0").filter(Boolean).sort()) === JSON.stringify(paths.map((path) => `${mode} ${path}`).sort());
}

export type PackageAssessment = {
	name: string;
	changed: boolean;
	impact: ReleaseImpact;
	targetVersion: string | null;
	notes: Array<{ category: NoteCategory; text: string }>;
};

export function validateReleaseInput(input: unknown): PrepareReleaseInput | { action: "publish"; approved: true; commitSha: string } {
	if (!input || typeof input !== "object" || Array.isArray(input)) {throw new Error('Input must be an object with action "prepare" or "publish".');}

	const value = input as Record<string, unknown>;

	if (value.action === "prepare") {
		if (value.requestOneZero !== undefined && value.requestOneZero !== true) {throw new Error("requestOneZero, when supplied, must be true.");}

		const result: PrepareReleaseInput = { action: "prepare" };

		if (value.requestOneZero === true) {result.requestOneZero = true;}

		return result;
	}

	if (value.action === "publish") {
		if (value.approved !== true) {throw new Error("Publishing requires explicit approved: true after the local-commit report.");}

		if (typeof value.commitSha !== "string" || !/^[a-f0-9]{40}$/i.test(value.commitSha)) {throw new Error("Publishing requires the exact 40-character release commit SHA.");}

		return { action: "publish", approved: true, commitSha: value.commitSha.toLowerCase() };
	}

	throw new Error('action must be "prepare" or "publish".');
}

export function parseAssessment(report: string, expected: { name: string; root: boolean }): PackageAssessment {
	let value: unknown;

	try {value = JSON.parse(report);}
	catch {throw new Error(`The release analysis agent for ${expected.name} did not return valid JSON.`);}

	if (!value || typeof value !== "object" || Array.isArray(value)) {throw new Error(`Assessment for ${expected.name} must be a JSON object.`);}

	const entry = value as Record<string, unknown>;

	if (entry.name !== expected.name) {throw new Error(`Assessment must name package ${expected.name}.`);}

	if (typeof entry.changed !== "boolean" || !["none", "patch", "substantial", "breaking"].includes(String(entry.impact))) {throw new Error(`Invalid impact assessment for ${expected.name}.`);}

	if (entry.changed === (entry.impact === "none")) {throw new Error(`Changed/impact disagreement for ${expected.name}.`);}

	if (entry.changed && (typeof entry.targetVersion !== "string" || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(entry.targetVersion))) {throw new Error(`Changed package ${expected.name} must include a stable targetVersion.`);}

	if (!entry.changed && entry.targetVersion !== null) {throw new Error(`Unchanged package ${expected.name} must have targetVersion:null.`);}

	if (expected.root && !entry.changed) {throw new Error("The root extension is always part of every release.");}

	const notes = entry.notes;

	if (!Array.isArray(notes) || (entry.changed && notes.length === 0) || (!entry.changed && notes.length !== 0)) {throw new Error(`Release notes must be non-empty only for changed package ${expected.name}.`);}

	const parsedNotes = notes.map((note: unknown) => {
		if (!note || typeof note !== "object" || Array.isArray(note)) {throw new Error(`Invalid release note for ${expected.name}.`);}

		const row = note as Record<string, unknown>;

		if (!["Added", "Changed", "Fixed", "Breaking changes"].includes(String(row.category)) || typeof row.text !== "string" || !row.text.trim() || /[\r\n]/.test(row.text)) {
			throw new Error(`Invalid release note for ${expected.name}.`);
		}

		return { category: row.category as NoteCategory, text: row.text.trim() };
	});

	return { name: expected.name, changed: entry.changed, impact: entry.impact as ReleaseImpact, targetVersion: entry.targetVersion as string | null, notes: parsedNotes };
}

export function compareVersions(left: string, right: string): number {
	const leftParts = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(left);
	const rightParts = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(right);

	if (!leftParts || !rightParts) {throw new Error(`Cannot compare non-stable SemVer versions: ${left}, ${right}`);}

	for (let index = 1; index <= 3; index++) {
		const difference = Number(leftParts[index]) - Number(rightParts[index]);

		if (difference !== 0) {return Math.sign(difference);}
	}

	return 0;
}

export function validateWorkspaceDependencyVersions(manifest: unknown, workspaces: Array<{ name: string; version: string }>): void {
	if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {throw new Error("Root package manifest must be an object.");}

	const packageManifest = manifest as Record<string, unknown>;
	const dependencySections = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];

	for (const workspace of workspaces) {
		for (const sectionName of dependencySections) {
			const section = packageManifest[sectionName];

			if (!section || typeof section !== "object" || Array.isArray(section)) {continue;}

			const version = (section as Record<string, unknown>)[workspace.name];

			if (version === undefined) {continue;}

			if (version !== workspace.version) {
				throw new Error(`Dependency ${workspace.name} in ${sectionName} must exactly match workspace version ${workspace.version}; found ${String(version)}.`);
			}
		}
	}
}

export function releaseTag(version: string): string {
	if (!/^\d+\.\d+\.\d+$/.test(version)) {throw new Error(`Invalid release version: ${version}`);}

	return `v${version}`;
}
