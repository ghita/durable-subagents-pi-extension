import { describe, expect, it } from "vitest";
import { extractRuntimeImports, packageNameFromSpecifier } from "../scripts/check-runtime-deps.mjs";

describe("runtime dependency validation", () => {
	it("extracts runtime imports and ignores type-only imports", () => {
		const source = `
			import "side-effect";
			import value from "default-pkg";
			import type { Type } from "types-pkg";
			import { type OnlyType, runtimeValue } from "mixed-pkg";
			import { type First, type Second } from "types-only-pkg";
			export { value } from "export-pkg";
			export type { Type } from "export-types-pkg";
			const loaded = import("dynamic-pkg");
			const required = require("require-pkg");
		`;

		const imports = extractRuntimeImports(source, "fixture.ts");
		expect(imports).toHaveLength(6);
		expect(imports).toEqual(expect.arrayContaining([
			"side-effect",
			"default-pkg",
			"mixed-pkg",
			"export-pkg",
			"dynamic-pkg",
			"require-pkg",
		]));
	});

	it("normalizes external package names and ignores built-ins and relative imports", () => {
		expect(packageNameFromSpecifier("./local.js")).toBeNull();
		expect(packageNameFromSpecifier("node:fs")).toBeNull();
		expect(packageNameFromSpecifier("fs")).toBeNull();
		expect(packageNameFromSpecifier("lodash/map")).toBe("lodash");
		expect(packageNameFromSpecifier("@scope/pkg/subpath")).toBe("@scope/pkg");
	});
});
