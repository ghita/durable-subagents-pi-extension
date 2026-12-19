import { loadSkills } from "@earendil-works/pi-coding-agent";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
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

describe("bundled skills", () => {
	it("registers the extension skill folder and publishes only the durable-subagents-search-method bundle", async () => {
		const packagePath = fileURLToPath(new URL("../package.json", import.meta.url));
		const packageJson = await readFile(packagePath, "utf8");

		expect(packageJson).toContain('"./.agents/skills"');
		expect(packageJson).toContain('".agents/skills/durable-subagents-search-method/"');
		expect(packageJson).not.toContain('".agents/skills/"');
	});

	it("reports which skill path wins when names collide", async () => {
		const cwd = await temporaryDirectory();
		const agentDir = await temporaryDirectory();
		await writeSkill(join(agentDir, "skills"), "durable-subagents-search-method");

		const result = loadSkills({ cwd, agentDir, skillPaths: [BUNDLED_SKILLS_PATH], includeDefaults: true });
		const warnings = formatSkillCollisionWarnings(result.diagnostics);

		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain('Skill "durable-subagents-search-method" is defined at multiple paths');
		expect(warnings[0]).toContain(join(agentDir, "skills", "durable-subagents-search-method", "SKILL.md"));
		expect(warnings[0]).toContain(join(BUNDLED_SKILLS_PATH, "durable-subagents-search-method", "SKILL.md"));
	});

	it("loads the bundled skill without dropping Pi's global or project default skill sources", async () => {
		const cwd = await temporaryDirectory();
		const agentDir = await temporaryDirectory();
		await writeSkill(join(agentDir, "skills"), "global-fixture");
		await writeSkill(join(cwd, ".pi", "skills"), "project-fixture");

		const result = loadSkills({
			cwd,
			agentDir,
			skillPaths: [BUNDLED_SKILLS_PATH],
			includeDefaults: true,
		});

		expect(result.skills.map(({ name }) => name).sort()).toEqual([
			"durable-subagents-search-method",
			"global-fixture",
			"project-fixture",
		]);
		expect(result.diagnostics).toEqual([]);
	});
});
