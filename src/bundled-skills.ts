import { fileURLToPath } from "node:url";

/** Extension skill discovery path; generic Pi discovery also loads user and project skills. */
export const BUNDLED_SKILLS_PATH = fileURLToPath(new URL("../.agents/skills", import.meta.url));
