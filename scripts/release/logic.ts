/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unsafe-dictionary-type, quality/no-unsafe-dictionary-type, typescript/no-unsafe-type-assertion -- SAFETY: Workflow arguments and model reports arrive as unknown JSON; the runtime checks below validate the exact required fields before using them. */

export type ReleaseImpact = "none" | "patch" | "substantial" | "breaking";

export type NoteCategory = "Added" | "Changed" | "Fixed" | "Breaking changes";

export type PrepareReleaseInput = { action: "prepare"; requestOneZero?: true };

export type CommandInvocation = { executable: string; shell: boolean };

export function commandInvocation(command: string, platform: string): CommandInvocation {
	const windowsNpm = command === "npm" && platform === "win32";

	return { executable: windowsNpm ? "npm.cmd" : command, shell: windowsNpm };
}

export function hasTrackedWorktreeChanges(status: string): boolean {
	return status.split("\0").filter(Boolean).some((entry) => entry.slice(0, 2) !== "??");
}

export type PackageAssessment = {
	name: string;
	changed: boolean;
	impact: ReleaseImpact;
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

export function bumpVersion(version: string, impact: Exclude<ReleaseImpact, "none">, requestOneZero = false): string {
	const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);

	if (!match) {throw new Error(`Unsupported stable SemVer version: ${version}`);}

	let major = Number(match[1]);
	let minor = Number(match[2]);
	let patch = Number(match[3]);

	if (requestOneZero) {
		if (major !== 0) {throw new Error("The explicit 1.0.0 request only applies to a 0.x root version.");}

		return "1.0.0";
	}

	if (impact === "patch") {patch++;}
	else if (impact === "substantial" || major === 0) {
		minor++;
		patch = 0;
	} else {
		major++;
		minor = 0;
		patch = 0;
	}

	return `${major}.${minor}.${patch}`;
}

export function parseAssessment(report: string, expected: Array<{ name: string; root: boolean }>): Array<PackageAssessment> {
	let value: unknown;

	try {value = JSON.parse(report);}
	catch {throw new Error("The release analysis agent did not return valid JSON.");}

	if (!value || typeof value !== "object" || Array.isArray(value) || !Array.isArray((value as { packages?: unknown }).packages)) {
		throw new Error('Agent response must be JSON shaped as {"packages":[...]} .');
	}

	const items = (value as { packages: Array<unknown> }).packages;

	if (items.length !== expected.length) {throw new Error("Agent response must contain exactly one assessment per publishable package.");}

	const expectedByName = new Map(expected.map((item) => [item.name, item]));
	const seen = new Set<string>();

	return items.map((item) => {
		if (!item || typeof item !== "object" || Array.isArray(item)) {throw new Error("Each package assessment must be an object.");}

		const entry = item as Record<string, unknown>;

		if (typeof entry.name !== "string" || !expectedByName.has(entry.name) || seen.has(entry.name)) {throw new Error("Assessment contains a missing, unknown, or duplicate package name.");}

		seen.add(entry.name);

		if (typeof entry.changed !== "boolean" || !["none", "patch", "substantial", "breaking"].includes(String(entry.impact))) {throw new Error(`Invalid impact assessment for ${entry.name}.`);}

		if (entry.changed === (entry.impact === "none")) {throw new Error(`Changed/impact disagreement for ${entry.name}.`);}

		const notes = entry.notes;

		if (!Array.isArray(notes) || (entry.changed && notes.length === 0) || (!entry.changed && notes.length !== 0)) {throw new Error(`Release notes must be non-empty only for changed package ${entry.name}.`);}

		const parsedNotes = notes.map((note: unknown) => {
			if (!note || typeof note !== "object" || Array.isArray(note)) {throw new Error(`Invalid release note for ${entry.name}.`);}

			const row = note as Record<string, unknown>;

			if (!["Added", "Changed", "Fixed", "Breaking changes"].includes(String(row.category)) || typeof row.text !== "string" || !row.text.trim() || /[\r\n]/.test(row.text)) {
				throw new Error(`Invalid release note for ${entry.name}.`);
			}

			return { category: row.category as NoteCategory, text: row.text.trim() };
		});

		const meta = expectedByName.get(entry.name);

		if (!meta) {throw new Error(`Unexpected package ${entry.name}.`);}

		if (meta.root && !entry.changed) {throw new Error("The root extension is always part of every release.");}

		return { name: entry.name, changed: entry.changed, impact: entry.impact as ReleaseImpact, notes: parsedNotes };
	});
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

export function versionSatisfiesRange(version: string, range: string): boolean | null {
	if (range === "*" || range === "latest") {return true;}

	const exact = /^(\^|~|>=)?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(range);

	if (!exact) {return null;}

	const operator = exact[1] ?? "=";
	const base = `${exact[2]}.${exact[3]}.${exact[4]}`;
	const comparison = compareVersions(version, base);

	if (operator === "=") {return comparison === 0;}

	if (operator === ">=") {return comparison >= 0;}

	const major = Number(exact[2]);
	const minor = Number(exact[3]);
	const patch = Number(exact[4]);
	let upper: string;

	if (operator === "~") {upper = `${major}.${minor + 1}.0`;}
	else if (major > 0) {upper = `${major + 1}.0.0`;}
	else if (minor > 0) {upper = `0.${minor + 1}.0`;}
	else {upper = `0.0.${patch + 1}`;}

	return comparison >= 0 && compareVersions(version, upper) < 0;
}

export function releaseTag(version: string): string {
	if (!/^\d+\.\d+\.\d+$/.test(version)) {throw new Error(`Invalid release version: ${version}`);}

	return `v${version}`;
}
