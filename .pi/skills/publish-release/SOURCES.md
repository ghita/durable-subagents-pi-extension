# Synthesis Sources and Decisions

## Classification and shape

- **Class:** workflow-process — versioned package release and external publication orchestration.
- **Primary shape:** inline-guidance. Every release needs the same ordered gates; no optional knowledge branch justified a runtime reference or script.
- **Secondary mechanics:** fixed prompt chain and plan/validate/execute. The version/package plan is reviewed before edits; external publishing is a separate, post-commit approval gate.
- **Rejected:** script-backed execution. The repo already provides package scripts and publication helpers; another script would duplicate behavior and could obscure user approval boundaries.
- **Portability:** the procedure is repository-specific where justified (`main`, npm workspaces, `gh`, manual `Release` workflow), but it directs future runs to inspect the live manifests/workflow rather than assume those details remain fixed.

## Sources

| Source | Trust | Contribution | Decision |
|---|---|---|---|
| `package.json`, `package-lock.json`, and `packages/*/package.json` | Repository authority | Root extension plus three independently published workspace packages; actual package names, versions, scripts, dependencies, and exports | Derive the package inventory dynamically; version only packages with approved release-worthy changes |
| `CHANGELOG.md` and `packages/*/CHANGELOG.md` | Repository authority | Existing root dated release headings and workspace version headings | Preserve each file's format; record precise package API breaks in release notes |
| `.github/workflows/release.yml` | Repository authority | `workflow_dispatch`, npm publication ordering, build/typecheck/lint/tests/tarball validation and published-package smoke test | Inspect on each run; tag creation alone does not publish this repository |
| `scripts/npm-release.mjs` and `scripts/publish-*-if-needed.mjs` | Repository implementation | Exact-version npm lookup/publish guard; transient and not-found failures distinguished | Treat registry errors conservatively; verify exact versions before publication; rely on workflow ordering only while it remains present |
| `.pi/skills/start-factory/SKILL.md` | In-repository prior art | Preserve user work, verify branch/base, scope commits, and report blockers rather than destructively recovering | Apply the same non-destructive workspace discipline to release prep |
| GitHub release `v0.7.1` and `v0.7.2`; npm versions through `0.7.2` | Operational history | Release/tag conventions and actual latest stable published versions | Discover real remote state before asking for a version; never infer from a local manifest alone |
| Commit `38b4bab` / tag `v0.7.2`, release workflow run `50755305611` | Operational evidence | Release commit, annotated tag, GitHub Release, manual workflow dispatch, and successful publish/smoke test | Document separate local commit and externally authorized publish phase |
| Release-session push rejection: remote `main` advanced to `6eff104` after the initial local release base; release commit had to be rebased and all checks rerun | Operational failure/recovery evidence | A previously current local `main` can become stale while release preparation is in progress | Fetch again immediately before commit/push; rebase only the isolated release commit; never force-push; rerun gates after rebase |
| User request in this session | Direct requirement | Ask after published-version discovery; explicitly ask patch vs minor (and other reasonable SemVer choices); analyze all packages/API compatibility; build and lint; commit on latest main; ask again before GitHub publishing | Enforce both version-plan confirmation and distinct post-commit publish confirmation |

## Coverage matrix

| Required dimension | Coverage |
|---|---|
| Preconditions | Current default branch, latest remote state, tracked/related work, package inventory, remote/npm access |
| Ordered flow | Discovery → full diff/API review → user version choice → changelogs/manifests → validation → latest-main commit → explicit publish approval → publish and verify |
| Safety/permissions | No destructive cleanup or unrelated staging; no existing-version reuse; no external publishing without explicit post-commit approval |
| Validation | Build all workspaces, lint, tests, current release workflow's package/tarball checks, manifests/lockfile/tag checks |
| Failure/recovery | Registry errors stop; stale main triggers safe isolated rebase and full retest; conflicts or partial publication stop for user direction |
| Reporting | Per-package versions and impact, breaking API notes, checks, commit, approval state, release/workflow links |
| Version variance | Inspect live manifests and release workflow; honor independent workspace package versions and current tag convention |

## Description optimization

- **Should trigger:** “Prepare the next release”; “Should this be 0.8.0 or a patch?”; “Update package versions and changelogs for a release”; “Tag and publish the npm packages”; “Create a release from latest main.”
- **Should not trigger:** “Deploy my app”; “Fix this lint failure”; “Implement a feature”; “Explain what SemVer means” without a release operation.
- Final description is in `SKILL.md`; it names release preparation/tagging/publication and the explicit confirmation boundary.

## Gaps and stopping rationale

- No formal repository document specifies SemVer policy for all pre-1.0 workspace packages. The runtime skill asks the maintainer to choose when multiple levels remain reasonable.
- No separate package-specific release workflow was found; verify package `private` fields and current release automation on each run.
- Further source collection was low-yield: repository manifests, changelogs, release workflow, helpers, live published versions, and a complete recent release run covered the required process and failure paths.
