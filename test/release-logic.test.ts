import { describe, expect, it } from "vitest";
import { bumpVersion, commandInvocation, compareVersions, hasTrackedWorktreeChanges, parseAssessment, releaseTag, validateReleaseInput, versionSatisfiesRange } from "../scripts/release/logic.ts";

describe("release workflow policy and validation", () => {
	it("uses the Windows npm command shell without shelling out for other executables", () => {
		expect(commandInvocation("npm", "win32")).toEqual({ executable: "npm.cmd", shell: true });
		expect(commandInvocation("npm", "linux")).toEqual({ executable: "npm", shell: false });
		expect(commandInvocation("git", "win32")).toEqual({ executable: "git", shell: false });
	});

	it("allows untracked-only work while detecting staged and tracked changes", () => {
		expect(hasTrackedWorktreeChanges("?? new-file\0?? folder/file\0")).toBe(false);
		expect(hasTrackedWorktreeChanges(" M tracked-file\0")).toBe(true);
		expect(hasTrackedWorktreeChanges("A  staged-file\0")).toBe(true);
		expect(hasTrackedWorktreeChanges("")).toBe(false);
	});

	it("applies patch by default, minor for substantial pre-1.0 capability or breaking changes", () => {
		expect(bumpVersion("0.7.0", "patch")).toBe("0.7.1");
		expect(bumpVersion("0.7.0", "substantial")).toBe("0.8.0");
		expect(bumpVersion("0.7.0", "breaking")).toBe("0.8.0");
		expect(bumpVersion("1.7.0", "substantial")).toBe("1.8.0");
		expect(bumpVersion("1.7.0", "breaking")).toBe("2.0.0");
	});

	it("uses 1.0.0 only on an explicit request", () => {
		expect(bumpVersion("0.7.3", "patch")).toBe("0.7.4");
		expect(bumpVersion("0.7.3", "patch", true)).toBe("1.0.0");
		expect(() => bumpVersion("1.0.0", "patch", true)).toThrow("only applies to a 0.x");
	});

	it("validates prepare and explicit post-commit publish parameters", () => {
		expect(validateReleaseInput({ action: "prepare" })).toEqual({ action: "prepare" });
		expect(validateReleaseInput({ action: "prepare", requestOneZero: true })).toEqual({ action: "prepare", requestOneZero: true });
		expect(() => validateReleaseInput({ action: "publish", commitSha: "a".repeat(40) })).toThrow("explicit approved: true");
		expect(validateReleaseInput({ action: "publish", approved: true, commitSha: "A".repeat(40) })).toEqual({ action: "publish", approved: true, commitSha: "a".repeat(40) });
		expect(() => validateReleaseInput({ action: "publish", approved: true, commitSha: "abc" })).toThrow("40-character");
		expect(() => validateReleaseInput({ action: "other" })).toThrow('action must be "prepare" or "publish"');
	});

	it("requires a complete, strict package assessment with notes only for released packages", () => {
		const expected = [{ name: "root", root: true }, { name: "workspace", root: false }];

		const report = JSON.stringify({ packages: [
			{ name: "root", changed: true, impact: "patch", notes: [{ category: "Fixed", text: "Fix the API." }] },
			{ name: "workspace", changed: false, impact: "none", notes: [] },
		] });

		expect(parseAssessment(report, expected)).toHaveLength(2);

		expect(() => parseAssessment("not JSON", expected)).toThrow("valid JSON");
		expect(() => parseAssessment(JSON.stringify({ packages: [{ name: "workspace", changed: false, impact: "none", notes: [] }] }), expected)).toThrow("exactly one");
		expect(() => parseAssessment(JSON.stringify({ packages: [
			{ name: "root", changed: false, impact: "none", notes: [] },
			{ name: "workspace", changed: false, impact: "none", notes: [] },
		] }), expected)).toThrow("root extension is always");
		expect(() => parseAssessment(JSON.stringify({ packages: [
			{ name: "root", changed: true, impact: "patch", notes: [{ category: "Added", text: "two\nlines" }] },
			{ name: "workspace", changed: false, impact: "none", notes: [] },
		] }), expected)).toThrow("Invalid release note");
	});

	it("compares stable versions numerically and formats release tags", () => {
		expect(compareVersions("0.10.0", "0.9.9")).toBe(1);
		expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
		expect(() => compareVersions("latest", "1.0.0")).toThrow("non-stable SemVer");
		expect(versionSatisfiesRange("1.2.0", "^1.1.1")).toBe(true);
		expect(versionSatisfiesRange("1.2.0", "^1.2.1")).toBe(false);
		expect(versionSatisfiesRange("0.8.0", "^0.7.3")).toBe(false);
		expect(versionSatisfiesRange("0.8.0", "workspace:*")).toBe(null);
		expect(releaseTag("0.7.4")).toBe("v0.7.4");
		expect(() => releaseTag("latest")).toThrow("Invalid release version");
	});
});
