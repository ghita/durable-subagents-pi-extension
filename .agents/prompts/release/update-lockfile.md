Update only `package-lock.json` for the supplied release plan. Preserve its existing formatting and dependency metadata. Ensure the lockfile's top-level version, `packages[""].version`, and each listed workspace entry's version match the requested versions. Ensure lockfile root dependency ranges match the already-updated root `package.json`. Do not modify package manifests or changelogs. Do not run shell commands, stage, commit, tag, push, publish, or edit any other files. Confirm briefly when done.

Plan:
{{CONTEXT}}
