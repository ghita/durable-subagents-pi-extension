import { CodingTools } from "@earendil-works/pi-durable/tools";
import type { Extension, ToolRegistration } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { ToolRegistry } from "../src/tool-registry.ts";

function fixtureTool(name: string): ToolRegistration {
	const template = CodingTools.tools?.[0];

	if (template === undefined) {throw new Error("Coding Tools fixture registration is unavailable.");}

	return { ...template, name };
}

describe("ToolRegistry", () => {
	it("discovers arbitrary registered names and resolves exact registrations", () => {
		const registration = fixtureTool("vendor_custom_tool");
		const extension: Extension = { name: "vendor-tools", tools: [registration] };
		const registry = new ToolRegistry([extension]);

		expect(registry.toolNames).toEqual(["vendor_custom_tool"]);
		expect(Object.isFrozen(registry.toolNames)).toBe(true);
		expect(registry.resolve(["vendor_custom_tool"])).toEqual({ tools: [registration], extensions: [extension] });
	});

	it("preserves requested registration order and deduplicates owners by first use", () => {
		const alpha = fixtureTool("alpha");
		const beta = fixtureTool("beta");
		const gamma = fixtureTool("gamma");
		const first: Extension = { name: "first-provider", tools: [alpha, beta] };
		const second: Extension = { name: "second-provider", tools: [gamma] };
		const registry = new ToolRegistry([first, second]);

		const selection = registry.resolve(["gamma", "alpha", "beta"]);

		expect(selection.tools).toEqual([gamma, alpha, beta]);
		expect(selection.extensions).toEqual([second, first]);
		expect(selection.tools[0]).toBe(gamma);
	});

	it("rejects unknown requested names at runtime", () => {
		const registry = new ToolRegistry([{ name: "provider", tools: [fixtureTool("known")] }]);

		expect(() => registry.resolve(["not_registered"])).toThrow(/not_registered.*unavailable/);
	});

	it("rejects a name registered by multiple providers and identifies both providers", () => {
		const first: Extension = { name: "provider-one", tools: [fixtureTool("ambiguous")] };
		const second: Extension = { name: "provider-two", tools: [fixtureTool("ambiguous")] };

		expect(() => new ToolRegistry([first, second])).toThrow(/ambiguous.*provider-one.*provider-two/);
	});
});
