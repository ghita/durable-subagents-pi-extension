# Publish Release Specification

## Intent

Prepare a repository release with verified version history, package-by-package impact analysis, user-approved SemVer targets, synchronized changelogs/manifests, and local validation. Separate local release preparation from external GitHub/npm publication.

## Scope

In scope:
- Root extension and publishable npm workspace packages.
- Git tags/releases, npm version discovery, release notes, package compatibility review, build/lint/test gates, release commit, and user-authorized publish workflow.

Out of scope:
- Designing product changes or selecting release scope without user approval.
- Force-pushing, overwriting published versions, manually bypassing release automation, or publishing without explicit post-commit confirmation.
- General deployment or non-release CI work.

## Users And Trigger Context

- Primary users: maintainers preparing a versioned release of this repository.
- Common requests: prepare a release, choose a tag/version, bump package versions, update release changelogs, tag/publish to npm/GitHub.
- Should not trigger for ordinary feature implementation, generic CI troubleshooting, or unrelated deployment tasks.

## Runtime Contract

- Discover current repository packages and published state before asking for the exact release version/tag.
- Analyze changes since the previous release across root and every publishable workspace, including public API compatibility.
- Ask the user to choose/confirm the root SemVer level and exact tag, and approve affected workspace versions before edits.
- Build all packages, lint, test, and run current package/release validations.
- Create a local release commit based on latest default-branch main; pause and explicitly ask before any push, tag, GitHub Release, workflow dispatch, or npm publication.
- Expected bundled files loaded at runtime: `SKILL.md` only.

## Source And Evidence Model

Authoritative sources: repository manifests, lockfile, workspace changelogs, release workflow, package scripts, Git tags/releases, npm registry, public exports/declarations, and diffs from the prior release.

Use observed release history and CI outcomes to refine recovery guidance. Do not store credentials, private package data, or user-specific release secrets.

## Reference Architecture

- `SKILL.md`: complete ordered runtime procedure, approvals, validation, failure handling, and reporting.
- `SOURCES.md`: provenance, synthesis decisions, coverage, and known gaps.
- `references/`: none; all release steps are needed on every invocation and fit in one procedure.
- `scripts/` and `assets/`: none; repository npm, git, and GitHub tools provide the required operations.

## Validation

- Lightweight: parse frontmatter, verify skill name/directory match, verify procedural ordering and mandatory publish confirmation, check all file paths and references.
- Deeper: compare runtime steps against current package manifests, changelog formats, `.github/workflows/release.yml`, and release helper scripts; run the Skill Writer quick validator.
- Acceptance gates: exact published-version discovery precedes version choice; package scope and API breaks are reported; build/lint/test/package gates are required; final commit is based on latest main; publication requires explicit post-commit approval.

## Known Limitations

- npm, GitHub CLI, or remote access may be unavailable; the skill must stop rather than guess published state.
- SemVer policy for unstable workspace packages can be repository-specific; the skill requires the agent to state the proposed convention and ask the user when compatibility does not determine a unique bump.
- A release workflow may change trigger or publish scope; inspect it on every run.

## Maintenance Notes

- Update `SKILL.md` when package layout, release workflow, approval boundaries, or validation gates change.
- Update `SOURCES.md` when the repository release process changes or a release exposes a new failure/recovery lesson.
