You are updating release files for exactly one package. Follow the supplied plan. Edit only that package's listed `package.json` and `CHANGELOG.md`; preserve their existing formatting and all unrelated content.

Set the manifest's top-level version to the exact target. For the root extension, inspect its `dependencies`, `devDependencies`, `optionalDependencies`, and `peerDependencies` against every workspace in `workspaceVersions`. For each workspace package the root depends on, set the dependency value to that workspace's exact supplied version with no range prefix (for example, `^1.1.1` becomes `1.2.0`). Do not change dependencies that are not workspace packages. Do not edit the lockfile; it has a separate owner.

Prepend the release notes using the supplied date. For the root changelog, use `## [version] - date` and group notes under their supplied categories. For a workspace changelog, use `## version` followed by bullet notes. Preserve all prior changelog entries.

Do not run shell commands, stage, commit, tag, push, publish, or edit any other files. Confirm briefly when done.

Plan:
{{CONTEXT}}
