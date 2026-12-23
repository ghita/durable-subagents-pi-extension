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

Preparation requires a completely clean `main` already synced with `origin/main`; it does not fast-forward the checkout for you. It discovers the root and publishable workspace manifests and finds the latest merged stable release tag. Do not query npm for published versions; unchanged package versions are assumed to be released. It runs the shared assessment prompt once per package in parallel, including the root extension. Each agent assesses only its package, drafts notes, and proposes the exact target version under the policy in the prompt. Outputs are strictly parsed; malformed or ambiguous analysis stops the workflow. The root is always released; unaffected workspaces are not bumped. After target versions are known, package-edit agents run concurrently with disjoint manifest/changelog ownership; a separate lockfile agent runs afterward because the lockfile is shared. The workflow checks target versions, changelog headings, the exact changed-file set, and checkout base before running gates or staging anything. Editing agents must not run shell commands, stage, commit, tag, push, publish, or edit paths outside their assigned plan.

The workflow stages only explicit manifest, changelog, and lockfile paths. It refuses to run if any tracked or untracked changes exist, and stops on unsafe state or failed checks; it does not publish as part of prepare. It runs the complete release gate through `npm run check:release`.

Show the complete prepare result, including commit SHA, root tag/version, each publishable package's old and target versions or unaffected status, impact and release notes, files changed, and the release-gate result. Then STOP and ask the user this explicit post-commit question:

> The release commit is ready locally. Do you want me to start GitHub publishing? This will push the commit and tag, create a GitHub Release, and run the repository's publish workflow, which may publish the listed npm packages.

A request to prepare, prior permission, silence, unclear language, or approval of a version is **not** permission to publish. Do not rerun prepare just to get approval.

## Publish only after a clear yes

Only after an unambiguous affirmative answer to the post-commit question, invoke the workflow with the exact SHA from the report:

```json
{"action":"publish","approved":true,"commitSha":"<exact 40-character SHA from prepare report>"}
```

Do not change the SHA or assume the current `HEAD` is the approved release. The workflow requires a completely clean worktree and rechecks commit identity, fast-forward parent against freshly fetched `origin/main`, and tag availability before it acts. It pushes the release commit, uses `gh release create --target <approved-sha>` to create the GitHub Release and remote tag at that exact commit, verifies the tag and remote `main`, dispatches the existing `Release` workflow at the approved release tag with the exact approved SHA as a required input, and verifies that the run resolved to that SHA and succeeded. Use a `gh` version that returns the run URL from `gh workflow run`. If dispatch succeeds without a URL, inspect GitHub Actions rather than dispatching again. The GitHub workflow checks out the ref and compares its actual commit to the approved SHA before building or publishing anything. If any recheck fails, any operation has an uncertain outcome, or publishing partially fails, stop and report the exact state. Never force-push, retag, manually publish to npm, or retry a failed external publication without new user direction.

## Safety

Never reset, clean, stash, overwrite, or silently switch branches. Preserve user work and stop when it cannot be safely isolated. Never push, tag, create a GitHub Release, dispatch, or publish during preparation. The prepare result is a detailed report that must be shown before asking for the separate publish decision.
