import { describe, expect, it } from "vitest";
import { parseAgentsCommand } from "../src/command-parser.ts";

describe("/agents command parsing", () => {
	it("routes workflow subcommands through /agents", () => {
		expect(parseAgentsCommand("workflows")).toEqual({ action: "workflows", args: "" });
		expect(parseAgentsCommand("workflows approve")).toEqual({ action: "workflows", args: "approve" });
	});

	it("accepts stats and session usage without arguments", () => {
		expect(parseAgentsCommand("stats")).toEqual({ action: "stats" });
		expect(parseAgentsCommand("usage")).toEqual({ action: "usage" });
		expect(() => parseAgentsCommand("usage now")).toThrow(/Unexpected arguments/);
	});

	it("accepts install without arguments", () => {
		expect(parseAgentsCommand("install")).toEqual({ action: "install" });
		expect(() => parseAgentsCommand("install now")).toThrow(/Unexpected arguments/);
	});

	it("reports or sets the Herdr pane budget using an explicit command path", () => {
		expect(parseAgentsCommand("herdr panes")).toEqual({ action: "herdr-panes" });

		for (const limit of [0, 3, 100, Number.MAX_SAFE_INTEGER]) {
			expect(parseAgentsCommand(` herdr panes ${limit} `)).toEqual({ action: "herdr-panes", limit });
		}

		expect(() => parseAgentsCommand("panes")).toThrow(/Unknown \/agents action/);
	});

	it.each(["-1", "+1", "1.5", "NaN", "Infinity", "1e2", "0x10", "9007199254740992", "1 2", '""'])("rejects invalid budget %s", (argument) => {
		expect(() => parseAgentsCommand(`herdr panes ${argument}`)).toThrow(/nonnegative safe integer/);
	});
});
