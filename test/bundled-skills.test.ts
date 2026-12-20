import { loadSkills } from "@earendil-works/pi-coding-agent";
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { BUNDLED_SKILLS_PATH } from "../src/bundled-skills.ts";
import { formatSkillCollisionWarnings } from "../src/skill-collisions.ts";

const temporaryDirectories: Array<string> = [];

async function temporaryDirectory(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "durable-subagent-skills-"));
	temporaryDirectories.push(directory);

	return directory;
}

async function writeSkill(root: string, name: string): Promise<void> {
	const skillDirectory = join(root, name);
	await mkdir(skillDirectory, { recursive: true });
	await writeFile(join(skillDirectory, "SKILL.md"), `---\nname: ${name}\ndescription: Fixture skill.\n---\n\nFixture instructions.\n`, "utf8");
}

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("extension skills", () => {
	it("does not package a bundled skill directory", async () => {
		const packagePath = fileURLToPath(new URL("../package.json", import.meta.url));
		const packageJson = await readFile(packagePath, "utf8");

		expect(packageJson).toContain('"./.agents/skills"');
		expect(packageJson).not.toContain('".agents/skills/');
		await expect(access(BUNDLED_SKILLS_PATH)).rejects.toThrow();
	});

	it("reports collisions between user-provided skill sources", async () => {
		const cwd = await temporaryDirectory();
		const agentDir = await temporaryDirectory();
		const configuredSkillDir = await temporaryDirectory();
		await writeSkill(join(agentDir, "skills"), "shared-fixture");
		await writeSkill(configuredSkillDir, "shared-fixture");

		const result = loadSkills({ cwd, agentDir, skillPaths: [configuredSkillDir], includeDefaults: true });
		const warnings = formatSkillCollisionWarnings(result.diagnostics);

		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain('Skill "shared-fixture" is defined at multiple paths');
		expect(warnings[0]).toContain(join(agentDir, "skills", "shared-fixture", "SKILL.md"));
		expect(warnings[0]).toContain(join(configuredSkillDir, "shared-fixture", "SKILL.md"));
	});

	it("continues loading global, project, and configured user skills with extension skills absent", async () => {
		const cwd = await temporaryDirectory();
		const agentDir = await temporaryDirectory();
		const configuredSkillDir = await temporaryDirectory();
		await writeSkill(join(agentDir, "skills"), "global-fixture");
		await writeSkill(join(cwd, ".pi", "skills"), "project-fixture");
		await writeSkill(configuredSkillDir, "personal-fixture");

		const result = loadSkills({
			cwd,
			agentDir,
			skillPaths: [configuredSkillDir],
			includeDefaults: true,
		});

		expect(result.skills.map(({ name }) => name).sort()).toEqual([
			"global-fixture",
			"personal-fixture",
			"project-fixture",
		]);
		expect(result.diagnostics).toEqual([]);
	});
});
