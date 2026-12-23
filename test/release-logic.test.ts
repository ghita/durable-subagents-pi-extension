import { describe, expect, it } from "vitest";
import { commandInvocation, compareVersions, matchesReleaseStatus, parseAssessment, releaseTag, validateReleaseInput, validateWorkspaceDependencyVersions } from "../scripts/release/logic.ts";

describe("release workflow policy and validation", () => {
	it("uses the Windows npm command shell without shelling out for other executables", () => {
		expect(commandInvocation("npm", "win32")).toEqual({ executable: "npm.cmd", shell: true });
		expect(commandInvocation("npm", "linux")).toEqual({ executable: "npm", shell: false });
		expect(commandInvocation("git", "win32")).toEqual({ executable: "git", shell: false });
	});

	it("requires exactly the allowed release paths in the expected index state", () => {
		const paths = ["CHANGELOG.md", "package.json"];
		const edits = " M package.json\0 M CHANGELOG.md\0";
		expect(matchesReleaseStatus(edits, paths)).toBe(true);
		expect(matchesReleaseStatus(`${edits}?? extra file\0`, paths)).toBe(false);
		expect(matchesReleaseStatus(" M package.json\0", paths)).toBe(false);
		expect(matchesReleaseStatus(" D package.json\0 M CHANGELOG.md\0", paths)).toBe(false);
		expect(matchesReleaseStatus(edits, paths, "M ")).toBe(false);
		expect(matchesReleaseStatus("M  package.json\0M  CHANGELOG.md\0", paths, "M ")).toBe(true);
	});

	it("validates prepare and explicit post-commit publish parameters", () => {
		expect(validateReleaseInput({ action: "prepare" })).toEqual({ action: "prepare" });
		expect(validateReleaseInput({ action: "prepare", requestOneZero: true })).toEqual({ action: "prepare", requestOneZero: true });
		expect(() => validateReleaseInput({ action: "publish", commitSha: "a".repeat(40) })).toThrow("explicit approved: true");
		expect(validateReleaseInput({ action: "publish", approved: true, commitSha: "A".repeat(40) })).toEqual({ action: "publish", approved: true, commitSha: "a".repeat(40) });
		expect(() => validateReleaseInput({ action: "publish", approved: true, commitSha: "abc" })).toThrow("40-character");
		expect(() => validateReleaseInput({ action: "other" })).toThrow('action must be "prepare" or "publish"');
	});

	it("validates one package assessment and its proposed version", () => {
		const expected = { name: "root", root: true };
		const report = JSON.stringify({ name: "root", changed: true, impact: "patch", targetVersion: "0.7.4", notes: [{ category: "Fixed", text: "Fix the API." }] });
		expect(parseAssessment(report, expected)).toMatchObject({ name: "root", targetVersion: "0.7.4" });
		expect(() => parseAssessment("not JSON", expected)).toThrow("valid JSON");
		expect(() => parseAssessment(JSON.stringify({ name: "other", changed: true }), expected)).toThrow("must name package");
		expect(() => parseAssessment(JSON.stringify({ name: "root", changed: true, impact: "patch", targetVersion: "not-semver", notes: [{ category: "Fixed", text: "Fix it." }] }), expected)).toThrow("stable targetVersion");
		expect(() => parseAssessment(JSON.stringify({ name: "root", changed: false, impact: "none", targetVersion: null, notes: [] }), expected)).toThrow("root extension is always");
		expect(() => parseAssessment(JSON.stringify({ name: "root", changed: true, impact: "patch", targetVersion: "0.7.4", notes: [{ category: "Added", text: "two\nlines" }] }), expected)).toThrow("Invalid release note");
		expect(parseAssessment(JSON.stringify({ name: "workspace", changed: false, impact: "none", targetVersion: null, notes: [] }), { name: "workspace", root: false }).changed).toBe(false);
	});

	it("compares stable versions numerically and formats release tags", () => {
		expect(compareVersions("0.10.0", "0.9.9")).toBe(1);
		expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
		expect(() => compareVersions("latest", "1.0.0")).toThrow("non-stable SemVer");
		expect(releaseTag("0.7.4")).toBe("v0.7.4");
		expect(() => releaseTag("latest")).toThrow("Invalid release version");
	});

	it("requires root workspace dependency versions to be exact", () => {
		const workspaces = [{ name: "@example/workflows", version: "1.2.0" }];

		expect(() => validateWorkspaceDependencyVersions({ dependencies: { "@example/workflows": "^1.2.0" } }, workspaces)).toThrow("must exactly match workspace version 1.2.0");
		expect(() => validateWorkspaceDependencyVersions({ dependencies: { "@example/workflows": "1.1.1" } }, workspaces)).toThrow("must exactly match workspace version 1.2.0");
		expect(() => validateWorkspaceDependencyVersions({ dependencies: { "@example/workflows": "1.2.0" } }, workspaces)).not.toThrow();
		expect(() => validateWorkspaceDependencyVersions({ optionalDependencies: { "@example/workflows": "1.2.0" } }, workspaces)).not.toThrow();
		expect(() => validateWorkspaceDependencyVersions({ dependencies: {} }, workspaces)).not.toThrow();
	});
});
