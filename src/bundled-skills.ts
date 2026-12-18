import { fileURLToPath } from "node:url";

/** Bundled skills shipped alongside the extension package. */
export const BUNDLED_SKILLS_PATH = fileURLToPath(new URL("../.agents/skills", import.meta.url));
