import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
	resolve: {
		alias: {
			"@ghita-m/agent-workflows": fileURLToPath(new URL("./packages/agent-workflows/dist/index.js", import.meta.url)),
			"@ghita-m/pi-durable-subagents": fileURLToPath(new URL("./packages/pi-durable-subagents/dist/index.js", import.meta.url)),
			"@ghita-m/pi-durable-tools": fileURLToPath(new URL("./packages/pi-durable-tools/dist/index.js", import.meta.url)),
		},
	},
	test: {
		include: ["test/**/*.test.ts"],
		environment: "node",
	},
});
