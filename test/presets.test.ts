import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { describePresetsForAgent, formatPresets } from "../src/format.ts";
import { getPresetOrFallback, installPackagedPresets, loadPackagedPresets, loadPresetCatalog, parseAgentPreset } from "../src/presets.ts";

const tempDirectories: Array<string> = [];

async function temporaryDirectory(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "durable-subagent-presets-"));
	tempDirectories.push(directory);

	return directory;
}

const validDefinition = (name = "researcher", extra = "") =>
	`---\nname: ${name}\ndescription: Research a topic and return a concise report.\nmodel: inherit\neffort: inherit\n${extra}---\n\nBe concise and cite sources.\n`;

afterEach(async () => {
	await Promise.all(tempDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("agent presets", () => {
	it("parses the required Claude-style metadata and preserves the Markdown body", () => {
		const preset = parseAgentPreset(
			"---\nname: researcher\ndescription: Find and summarize reliable sources.\ntools: [read, web_search]\nskills: [custom-research-skill]\nmodel: test-provider/test-model\neffort: high\n---\n\nBe concise and cite sources.\n",
		);

		expect(preset).toEqual({
			id: "researcher",
			description: "Find and summarize reliable sources.",
			tools: ["read", "web_search"],
			skills: ["custom-research-skill"],
			model: { provider: "test-provider", modelId: "test-model" },
			thinking: "high",
			instructions: "Be concise and cite sources.",
		});
	});

	it("accepts arbitrary exact tool names and rejects empty, whitespace-padded, or duplicate names", () => {
		expect(parseAgentPreset(validDefinition("custom", 'tools: ["vendor.custom_tool"]\n')).tools).toEqual(["vendor.custom_tool"]);
		expect(() => parseAgentPreset(validDefinition("empty-tool", 'tools: [""]\n'))).toThrow(/non-empty exact tool names/);
		expect(() => parseAgentPreset(validDefinition("padded-tool", 'tools: [" read"]\n'))).toThrow(/non-empty exact tool names/);
		expect(() => parseAgentPreset(validDefinition("duplicate-tool", "tools: [read, read]\n"))).toThrow(/Duplicate tool/);
		expect(() => parseAgentPreset(validDefinition("duplicate-skills", "skills: [search, search]\n"))).toThrow(/Duplicate skill/);
		expect(() => parseAgentPreset(validDefinition("empty-skill", "skills: [\"\"]\n"))).toThrow(/exact Pi skill names/);
	});

	it("accepts an empty tool allowlist without broadening tool access", () => {
		const preset = parseAgentPreset(validDefinition("writer", "tools: []\n"));
		expect(preset.tools).toEqual([]);
	});

	it("accepts a positive maxTurns override and rejects invalid preset values", () => {
		expect(parseAgentPreset(validDefinition("bounded", "maxTurns: 7\n")).maxTurns).toBe(7);
		expect(() => parseAgentPreset(validDefinition("zero-turns", "maxTurns: 0\n"))).toThrow(/maxTurns.*integer greater than zero/);
		expect(() => parseAgentPreset(validDefinition("fractional-turns", "maxTurns: 1.5\n"))).toThrow(/maxTurns.*integer greater than zero/);
		expect(() => parseAgentPreset(validDefinition("unsafe-turns", "maxTurns: 9007199254740992\n")))
			.toThrow(/maxTurns.*safe integer greater than zero/);
	});

	it("accepts the codemode opt-in and rejects non-boolean values", () => {
		expect(parseAgentPreset(validDefinition("scout", "codemode: true\n")).codemode).toBe(true);
		expect(() => parseAgentPreset(validDefinition("scout", "codemode: yes\n"))).toThrow(/codemode.*boolean/i);
	});

	it("accepts Pi-native thinking as an alias for effort", () => {
		const preset = parseAgentPreset(validDefinition("writer").replace("effort: inherit", "thinking: low"));
		expect(preset.thinking).toBe("low");
	});

	it("inherits the parent model when model is omitted", () => {
		const preset = parseAgentPreset(validDefinition().replace(String.raw`model: inherit\n`, ""));
		expect(preset.model).toBeUndefined();
	});

	it("represents inherited model and effort settings as live inheritance", () => {
		const preset = parseAgentPreset(validDefinition());
		expect(preset.model).toBeUndefined();
		expect(preset.thinking).toBeUndefined();
	});

	it("shows descriptions, allowed tools, and Code Mode status in user and parent-agent listings", () => {
		const preset = parseAgentPreset(validDefinition("researcher", "tools: [read, bash]\ncodemode: true\n"));
		const catalog = { entries: new Map([[preset.id, { preset }]]), valid: new Map([[preset.id, preset]]) };

		expect(formatPresets(catalog)).toContain("researcher — Research a topic and return a concise report. (tools: read, bash)");
		expect(describePresetsForAgent(catalog)).toContain("researcher — Research a topic and return a concise report.; tools: read, bash; skills: none; Code Mode: enabled");
	});

	it("describes default and empty tool allowlists and disabled Code Mode", () => {
		const allTools = parseAgentPreset(validDefinition("all-tools"));
		const noTools = parseAgentPreset(validDefinition("no-tools", "tools: []\n"));

		const catalog = {
			entries: new Map([[allTools.id, { preset: allTools }], [noTools.id, { preset: noTools }]]),
			valid: new Map([[allTools.id, allTools], [noTools.id, noTools]]),
		};

		const guidance = describePresetsForAgent(catalog);
		expect(guidance).toContain("all-tools — Research a topic and return a concise report.; tools: Coding Tools defaults; skills: none; Code Mode: disabled");
		expect(guidance).toContain("no-tools — Research a topic and return a concise report.; tools: none; skills: none; Code Mode: disabled");
	});

	it("ships lowercase Scout and Review definitions with inherited models, exact tools, effort, and Code Mode", async () => {
		const packaged = await loadPackagedPresets();
		expect(packaged.map(({ preset }) => preset.id)).toEqual(["researcher", "review", "scout"]);
		expect(packaged.map(({ preset }) => preset)).toMatchObject([
			{ id: "researcher", thinking: "medium", tools: ["web_search"] },
			{ id: "review", thinking: "high", tools: ["read", "bash"], codemode: true },
			{ id: "scout", thinking: "low", tools: ["read", "bash"], codemode: true },
		]);
		expect(packaged.find(({ preset }) => preset.id === "researcher")?.preset.skills).toBeUndefined();

		for (const { preset } of packaged) {expect(preset.model).toBeUndefined();}
	});

	it("refreshes the packaged researcher definition, preserves other user presets, and is idempotent", async () => {
		const agentDir = await temporaryDirectory();
		const existing = join(agentDir, "agents", "nested", "scout.md");
		const existingResearcher = join(agentDir, "agents", "nested", "researcher.md");
		await mkdir(join(agentDir, "agents", "nested"), { recursive: true });
		await writeFile(existing, validDefinition("scout", "tools: [read]\n"), "utf8");
		await writeFile(existingResearcher, validDefinition("researcher", "tools: [read]\n"), "utf8");
		const packaged = await loadPackagedPresets();

		const researcherSource = packaged.find(({ preset }) => preset.id === "researcher")?.source;
		const first = await installPackagedPresets(agentDir, packaged);
		expect(first).toEqual({ installed: ["review"], updated: ["researcher"], skipped: ["scout"] });
		expect(await readFile(existingResearcher, "utf8")).toBe(researcherSource);
		expect((await loadPresetCatalog(agentDir)).valid.has("review")).toBe(true);

		const second = await installPackagedPresets(agentDir, packaged);
		expect(second).toEqual({ installed: [], updated: ["researcher"], skipped: ["review", "scout"] });
		expect(await readFile(existingResearcher, "utf8")).toBe(researcherSource);
	});

	it("serializes concurrent installers through atomic publication without duplicate preset IDs", async () => {
		const agentDir = await temporaryDirectory();
		const packaged = await loadPackagedPresets();

		const [first, second] = await Promise.all([
			installPackagedPresets(agentDir, packaged),
			installPackagedPresets(agentDir, packaged),
		]);

		expect([...first.installed, ...second.installed].sort()).toEqual(["researcher", "review", "scout"]);
		expect([...first.skipped, ...second.skipped].sort()).toEqual(["researcher", "review", "scout"]);

		const ids: Array<string> = [];

		const visit = async (directory: string): Promise<void> => {
			for (const child of await readdir(directory, { withFileTypes: true })) {
				const path = join(directory, child.name);

				if (child.isDirectory()) {await visit(path);}
				else if (child.isFile() && child.name.endsWith(".md")) {
					ids.push(parseAgentPreset(await readFile(path, "utf8")).id);
				}
			}
		};

		await visit(join(agentDir, "agents"));
		expect(ids.sort()).toEqual(["researcher", "review", "scout"]);
		const catalog = await loadPresetCatalog(agentDir);
		expect([...catalog.valid.keys()].sort()).toEqual(["researcher", "review", "scout"]);
		expect(catalog.entries.get("review")?.error).toBeUndefined();
		expect(catalog.entries.get("scout")?.error).toBeUndefined();
	});

	it("installs when an unrelated file occupies the default target and chooses a safe alternate filename", async () => {
		const agentDir = await temporaryDirectory();
		const agentsDir = join(agentDir, "agents");
		const defaultTarget = join(agentsDir, "scout.md");
		const packageDir = join(agentsDir, "durable-subagents-pi-extension");
		const packageTarget = join(packageDir, "scout.md");
		await mkdir(packageDir, { recursive: true });
		await writeFile(defaultTarget, "# User notes, not an agent preset\n", "utf8");
		await writeFile(packageTarget, "# Package-folder notes, not an agent preset\n", "utf8");

		const result = await installPackagedPresets(agentDir, await loadPackagedPresets());
		expect(result).toEqual({ installed: ["researcher", "review", "scout"], updated: [], skipped: [] });
		expect(await readFile(defaultTarget, "utf8")).toContain("User notes");
		expect(await readFile(packageTarget, "utf8")).toContain("Package-folder notes");
		const catalog = await loadPresetCatalog(agentDir);
		expect(catalog.valid.has("scout")).toBe(true);
		expect(catalog.entries.get("scout")?.file).toBe("durable-subagents-pi-extension/scout-1.md");
		expect(await installPackagedPresets(agentDir, await loadPackagedPresets())).toEqual({
			installed: [], updated: ["researcher"], skipped: ["review", "scout"],
		});
	});

	it("keeps copied preset files after the packaged source is removed", async () => {
		const agentDir = await temporaryDirectory();
		const packageDir = await temporaryDirectory();
		const packaged = await loadPackagedPresets();
		await Promise.all(packaged.map(({ preset, source }) => writeFile(join(packageDir, `${preset.id}.md`), source, "utf8")));
		const installed = await installPackagedPresets(agentDir, await loadPackagedPresets(packageDir));
		expect(installed.installed).toEqual(["researcher", "review", "scout"]);
		await rm(packageDir, { recursive: true, force: true });

		const userPresets = await loadPresetCatalog(agentDir);
		expect(userPresets.valid.has("review")).toBe(true);
		expect(userPresets.valid.has("scout")).toBe(true);
	});

	it("shows missing packaged defaults and install guidance only when applicable", async () => {
		const agentDir = await temporaryDirectory();
		const packaged = await loadPackagedPresets();
		const emptyCatalog = await loadPresetCatalog(agentDir);
		expect(formatPresets(emptyCatalog, packaged)).toContain("Packaged defaults missing: researcher, review, scout. Run /agents install");

		await installPackagedPresets(agentDir, packaged.slice(0, 2));
		const partialCatalog = await loadPresetCatalog(agentDir);
		const listing = formatPresets(partialCatalog, packaged);
		expect(listing).toContain("Packaged defaults missing: scout");
		expect(listing).not.toContain("researcher, review, scout. Run /agents install");
	});

	it("recursively discovers named Markdown definitions and ignores supporting Markdown", async () => {
		const agentDir = await temporaryDirectory();
		const agentsDir = join(agentDir, "agents");
		await mkdir(join(agentsDir, "research", "nested"), { recursive: true });
		await writeFile(join(agentsDir, "research", "nested", "researcher.md"), validDefinition("deep-researcher"), "utf8");
		await writeFile(join(agentsDir, "research", "sources.md"), "# Sources\nNo agent metadata here.\n", "utf8");
		const catalog = await loadPresetCatalog(agentDir);

		expect([...catalog.valid.keys()]).toEqual(["deep-researcher"]);
		expect(catalog.entries.size).toBe(1);
		expect(catalog.valid.get("deep-researcher")?.description).toContain("Research a topic");
	});

	it("treats a missing preset as generic but fails closed for an invalid named preset", async () => {
		const agentDir = await temporaryDirectory();
		const file = join(agentDir, "agents", "nested", "broken.md");
		await mkdir(join(agentDir, "agents", "nested"), { recursive: true });
		await writeFile(file, validDefinition("broken", 'tools: [""]\n'), "utf8");
		const catalog = await loadPresetCatalog(agentDir);

		expect(getPresetOrFallback(catalog, "not-installed")).toBeUndefined();
		expect(() => getPresetOrFallback(catalog, "broken")).toThrow(/non-empty exact tool names/);
		expect(catalog.valid.has("broken")).toBe(false);
	});

	it("rejects all colliding definitions instead of depending on traversal order", async () => {
		const agentDir = await temporaryDirectory();
		await mkdir(join(agentDir, "agents", "a"), { recursive: true });
		await mkdir(join(agentDir, "agents", "z"), { recursive: true });
		await writeFile(join(agentDir, "agents", "a", "one.md"), validDefinition("same"), "utf8");
		await writeFile(join(agentDir, "agents", "z", "two.md"), validDefinition("same"), "utf8");
		const catalog = await loadPresetCatalog(agentDir);

		expect(catalog.valid.has("same")).toBe(false);
		expect(catalog.entries.get("same")?.error).toMatch(/a\/one.md, z\/two.md/);
		expect(() => getPresetOrFallback(catalog, "same")).toThrow(/Duplicate preset name/);
	});

	it.each([
		["unknown key", validDefinition("writer", "foo: bar\n")],
		["duplicate key", validDefinition("writer", "tools: [read]\ntools: [bash]\n")],
		["duplicate tool", validDefinition("writer", "tools: [read, read]\n")],
		["invalid model reference", validDefinition("writer").replace("model: inherit", "model: invalid")],
		["whitespace in model reference", validDefinition("writer").replace("model: inherit", "model: provider/ model")],
		["invalid effort", validDefinition("writer").replace("effort: inherit", "effort: limitless")],
		["conflicting effort aliases", validDefinition("writer", "thinking: high\n")],
		["missing required description", validDefinition("writer").replace("description: Research a topic and return a concise report.\n", "")],
		["invalid name", validDefinition("bad name")],
		["empty prompt", validDefinition("writer").replace("Be concise and cite sources.\n", "  \n")],
	])("rejects %s", (_label, markdown) => {
		expect(() => parseAgentPreset(markdown)).toThrow();
	});

	it("retains malformed frontmatter diagnostics and ignores valid files without a name", async () => {
		const agentDir = await temporaryDirectory();
		const agentsDir = join(agentDir, "agents");
		await mkdir(agentsDir, { recursive: true });
		await writeFile(join(agentsDir, "broken.md"), "---\nname: broken\ndescription: [unterminated\n---\nInstructions", "utf8");
		await writeFile(join(agentsDir, "unidentifiable.md"), "---\nname: [\n---\nInstructions", "utf8");
		await writeFile(join(agentsDir, "unclosed.md"), "---\nname: unclosed\ndescription: Missing closing delimiter\nmodel: inherit\neffort: high\n\nInstructions", "utf8");
		await writeFile(join(agentsDir, "non-string-id.md"), "---\nname: 123\ndescription: Numeric name\nmodel: inherit\neffort: high\n---\nInstructions", "utf8");
		await writeFile(join(agentsDir, "invalid-id.md"), validDefinition("bad name"), "utf8");
		await writeFile(join(agentsDir, "collision-malformed.md"), "---\nname: collision\ndescription: [unterminated\n---\nInstructions", "utf8");
		await writeFile(join(agentsDir, "collision-valid.md"), validDefinition("collision"), "utf8");
		await writeFile(join(agentsDir, "notes.md"), "---\ntitle: Notes\n---\nSupporting doc", "utf8");
		await writeFile(join(agentsDir, "scalar.md"), "---\njust a supporting note\n---\nBody", "utf8");
		await writeFile(join(agentsDir, "list.md"), "---\n- supporting\n- material\n---\nBody", "utf8");
		const catalog = await loadPresetCatalog(agentDir);

		expect(catalog.entries.get("broken")?.error).toMatch(/Invalid YAML frontmatter/);
		expect(() => getPresetOrFallback(catalog, "broken")).toThrow(/Preset "broken" is invalid/);
		expect(catalog.entries.get("unidentifiable.md")?.error).toMatch(/Invalid YAML frontmatter/);
		expect(catalog.entries.get("unclosed")?.error).toMatch(/Unclosed YAML frontmatter/);
		expect(() => getPresetOrFallback(catalog, "unclosed")).toThrow(/Preset "unclosed" is invalid/);
		expect(catalog.entries.get("123")?.error).toMatch(/preset ID string/);
		expect(() => getPresetOrFallback(catalog, "123")).toThrow(/Preset "123" is invalid/);
		expect(catalog.entries.get("bad name")?.error).toMatch(/preset ID/);
		expect(() => getPresetOrFallback(catalog, "bad name")).toThrow(/Preset "bad name" is invalid/);
		expect(catalog.entries.get("collision")?.error).toMatch(/collision-malformed.md, collision-valid.md/);
		expect(() => getPresetOrFallback(catalog, "collision")).toThrow(/Duplicate preset name/);
		expect(catalog.entries.has("notes.md")).toBe(false);
		expect(catalog.entries.has("scalar.md")).toBe(false);
		expect(catalog.entries.has("list.md")).toBe(false);
		expect(catalog.valid.size).toBe(0);
	});

	it("treats an absent agents directory as an empty catalog", async () => {
		const catalog = await loadPresetCatalog(await temporaryDirectory());
		expect(catalog.entries.size).toBe(0);
		expect(catalog.valid.size).toBe(0);
	});
});
