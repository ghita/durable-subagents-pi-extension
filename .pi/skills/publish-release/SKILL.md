---
name: publish-release
description: Prepares a local release commit through the project-local release workflow, then publishes only after the user explicitly approves the post-commit report.
---

# Prepare and publish a repository release

Use the project-local `.agents/workflows/release.ts` workflow for release mutations, checks, and publication. Run it with `action: "prepare"` first. The workflow discovers packages from manifests, checks release evidence, analyzes changes and drafts notes, applies the configured version policy, updates release files, runs the repository gates, and creates one local release commit. There is **no version-selection approval checkpoint**: routine compatible changes default to PATCH; substantial new user-facing capability or breaking API changes while a package is 0.x use MINOR. For packages at 1.x or later, breaking changes use MAJOR. Use root version 1.0.0 only when the user explicitly requested 1.0.0; pass `requestOneZero: true` only for that explicit request.

## Prepare once

Invoke:

```json
{"action":"prepare"}
```

For an explicit user request to release the root as 1.0.0, invoke `{"action":"prepare","requestOneZero":true}`. Do not infer this request from code or suggest an extra approval step for routine version selection.

Preparation must verify the checkout and latest `origin/main`, discover the root and publishable workspace manifests, inspect tags/releases and npm versions, establish the latest release baseline, and assess each package independently. The root is always released; unaffected workspaces are not bumped. The workflow's no-preset `ctx.agent(prompt, { label: "release impact and notes" })` is only for impact analysis and release-note drafting; workflow code owns all edits, gates, git operations, and any later publication. Agent output is strictly parsed, and ambiguous/malformed analysis stops the workflow.

The workflow stages explicit manifest, changelog, and lockfile paths only. It must not stage unrelated or untracked user files. It stops on unsafe state or failed checks; it does not publish as part of prepare. Release gates are run sequentially using the current release workflow commands: `npm run typecheck`, `npm run lint`, `npm test`, `npm run check:runtime-package`, `npm run check:workflows-package`, `npm run check:tools-package`, and `npm pack --dry-run`.

Show the complete prepare result, including commit SHA, root tag/version, each publishable package's old/current/latest and target versions or unaffected status, impact and release notes, files changed, untracked work preserved, and all validation results. Then STOP and ask the user this explicit post-commit question:

> The release commit is ready locally. Do you want me to start GitHub publishing? This will push the commit and tag, create a GitHub Release, and run the repository's publish workflow, which may publish the listed npm packages.

A request to prepare, prior permission, silence, unclear language, or approval of a version is **not** permission to publish. Do not rerun prepare just to get approval.

## Publish only after a clear yes

Only after an unambiguous affirmative answer to the post-commit question, invoke the workflow with the exact SHA from the report:

```json
{"action":"publish","approved":true,"commitSha":"<exact 40-character SHA from prepare report>"}
```

Do not change the SHA or assume the current `HEAD` is the approved release. The workflow rechecks that there are no staged or tracked worktree changes (untracked user files are permitted and left untouched), commit identity, fast-forward parent against freshly fetched `origin/main`, tag availability, and exact npm versions before it acts. It pushes the release commit, creates and pushes an annotated tag, verifies remote `main`, creates the GitHub Release, dispatches the existing `Release` workflow at the approved release tag with the exact approved SHA as a required input, and verifies that the run resolved to that SHA and the published package versions. The GitHub workflow checks out the ref and compares its actual commit to that SHA before building or publishing anything. If any recheck fails, any operation has an uncertain outcome, or publishing partially fails, stop and report the exact state. Never force-push, retag, manually publish to npm, or retry a failed external publication without new user direction.

## Safety

Never reset, clean, stash, overwrite, or silently switch branches. Preserve user work and stop when it cannot be safely isolated. Never push, tag, create a GitHub Release, dispatch, or publish during preparation. The prepare result is a detailed report that must be shown before asking for the separate publish decision.
