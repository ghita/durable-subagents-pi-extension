---
name: publish-release
description: Prepares versioned releases for this repository by checking published tags and npm versions, reviewing changes across the extension and workspace packages, choosing SemVer bumps with the user, updating changelogs and manifests, validating builds and lint, and committing on latest main. Use when asked to prepare, tag, or publish a release; it asks separately before pushing or starting GitHub/npm publication.
---

# Prepare and publish a repository release

Use this workflow for release preparation in this repository. A local release commit is not permission to publish. **Never push, create/push a tag, create a GitHub Release, dispatch a publish workflow, or publish to npm until the user explicitly approves the post-commit publishing prompt.**

## 1. Protect the checkout and establish the release base

1. Read repository instructions and inspect `git status --short --branch`, current branch, remotes, and default branch.
2. Fetch the default branch and tags. In this repository the default branch is `main` and the remote is usually `origin`; verify rather than assuming.
3. Prepare the release only from a clean, up-to-date `main` based on the latest fetched default branch. If clean local `main` is strictly behind, fast-forward it with `git merge --ff-only <remote>/<default-branch>` and verify the result. If the branch is not `main`, tracked changes exist, local commits are ahead/diverged, or the branch cannot be verified, stop and explain the blocker. Never reset, clean, stash, overwrite, or silently switch branches.
4. Untracked files may remain only if you inspect them, establish they are unrelated and excluded from the release, and guarantee they will not be staged. Stage explicit release paths only. If their scope is unclear, stop and ask.
5. Recheck the checkout state before editing. Preserve all unrelated user work.

## 2. Discover published packages, versions, and tags

1. Read the root `package.json` and every workspace manifest. Build the package inventory from manifests (name, version, workspace path, `private`, and package scripts); do not assume every workspace is publishable.
2. Discover the latest stable published npm version for **each publishable package**, using that package's actual name from its manifest. Also inspect remote Git tags and GitHub Releases to identify the latest repository release and its tag convention.
3. Treat an exact registry 404 as “not published.” Treat network, authentication, rate-limit, malformed, or other registry errors as unknown and stop; never mistake a failed lookup for an unpublished version.
4. Show the user the current manifest version, latest stable npm version, and latest relevant Git tag/release for the root and every publishable workspace. Flag discrepancies rather than silently reconciling them.
5. Never reuse an npm version or a remote Git tag. Before editing, verify any proposed exact version/tag is available.

## 3. Analyze all changes since the prior release

1. Select the most recent repository release tag on the default branch as the baseline. Inspect its ancestry and release notes; if the baseline is ambiguous, ask before proceeding.
2. Review the full change set from that tag to the latest default-branch commit, including commit subjects and path-filtered diffs for the root extension and every workspace package. Inspect source, public declarations/exports, manifests, tests, docs, and changelogs as relevant; do not rely only on `git diff --stat` or commit titles.
3. For each package, report whether its published artifact or consumer-visible behavior changed and whether it needs a new package version. Do not bump an unaffected workspace just because the root extension is releasing.
4. For each changed package, assess public API compatibility. Treat removed/renamed exports, incompatible signature/type/return-shape changes, newly required inputs, changed persisted/public data contracts, and incompatible peer/runtime requirements as potentially breaking. Distinguish public API changes from private implementation changes. If you cannot establish compatibility, state the uncertainty and ask.
5. Prepare a release plan table before changing files:

   | Package | Latest npm | Current manifest | Changes since baseline | Public API compatibility | Proposed version |
   |---|---:|---:|---|---|---:|

   The root extension is always part of the release. Include each publishable workspace, even when it is unaffected (say “no package release”). List each incompatible API change precisely by package and symbol/contract; say “none identified” only after checking.

## 4. Ask for the version and release scope

After discovery and analysis, present the published-version evidence, a concise change summary, the table above, and your recommendation. Ask the user to choose and confirm:

- the exact root release tag/version (normally `vMAJOR.MINOR.PATCH` in this repository); and
- whether the root release is a patch, minor, or major increment when more than one choice is reasonable (for example, from `0.7.2`: `v0.7.3` patch versus `v0.8.0` minor).

For every affected publishable workspace, show the proposed exact target version and ask the user to approve or adjust it. Explain compatibility-driven recommendations: use patch for compatible fixes, minor for additive features, and a breaking increment for incompatible API changes; for pre-1.0 packages, explain the proposed convention rather than assuming it. If the user already supplied an exact tag, repeat it alongside the discovered published versions and confirm that it is unused before editing. Do not infer the user's preferred bump level from the code alone.

Proceed only after the user confirms the release tag/version and package bump plan. Validate that the root package version matches the tag after removing the repository's `v` prefix and that no exact version/tag is already published.

## 5. Update changelogs and manifests

1. Update the root `CHANGELOG.md` and each workspace changelog whose package is being released, following that file's existing format and date convention.
2. Include user-visible changes, fixes, and developer/package changes as appropriate. For incompatible APIs, add a clearly labeled breaking-changes entry naming the package and the exact removed, changed, or newly required API/contract. If none were found, do not invent one.
3. Update versions only for the root and affected publishable packages approved in the plan. Update dependency ranges when a released workspace version requires it.
4. Keep `package-lock.json` synchronized with manifest versions and dependency ranges using the repository's npm workflow; inspect the resulting diff for unrelated lockfile churn.
5. Stage no unrelated files. Review the complete release diff and confirm every plan row matches the manifests and changelogs.

## 6. Run release validation

1. Inspect `.github/workflows/release.yml` and package scripts for the current release gates; use the repository's actual commands rather than assuming this workflow is unchanged.
2. At minimum, build all packages and lint. In this repository, `npm run build` builds the runtime, workflow, and tools workspaces and typechecks the extension; `npm run lint` runs Oxlint. Run them sequentially, not concurrently, because workspace builds clean and recreate generated output.
3. Run the tests and package/tarball validation commands required by the current release workflow (currently `npm test`, `npm run check:runtime-package`, `npm run check:workflows-package`, `npm run check:tools-package`, and `npm pack --dry-run`). Run checks sequentially when they share generated build output.
4. If any check fails, diagnose and fix only release-related issues; rerun the failing check and all affected gates. Do not weaken lint/tests or hide failures. If an unrelated/protected change blocks release validation, stop and ask.
5. Verify `git diff --check`, package JSON validity, manifest/lock version consistency, exact tag-to-root-version correspondence, changelog coverage, and the final staged diff. Ensure only the intended release files are staged.

## 7. Commit on the latest main, then pause for publishing approval

1. Immediately before committing, fetch the default branch again and verify this release is based on its latest commit. If it advanced during preparation, do not commit against the stale base: after confirming that only this run's explicit release files are changed, create one isolated local release commit and rebase that commit onto the new default-branch tip. Resolve conflicts carefully and rerun all release checks. If it advances after the commit, rebase only that same isolated release commit and rerun all checks. Never force-push. If there are pre-existing local commits, conflicts, or uncertainty about preserving work, stop and ask instead of improvising.
2. Create one local release commit on `main`, using a clear subject such as `chore(release): v0.8.0`. Do not push it yet.
3. Verify the commit contains only approved release files, the worktree has no staged/uncommitted release changes, and its base is latest `origin/main` (or the detected remote default branch).
4. Report the commit hash, exact tag, package versions, breaking-API notes, and validation results. Then ask explicitly:

   > The release commit is ready locally. Do you want me to start GitHub publishing? This will push the commit and tag, create a GitHub Release, and run the repository's publish workflow, which may publish the listed npm packages.

5. If the user says no, is unclear, or does not confirm, stop with the local commit only. Prior approval to prepare/version/commit is not approval for these external side effects.

## 8. Publish only after explicit post-commit approval

1. Re-fetch the default branch and tags; verify the release commit can be pushed fast-forward, the exact tag is still unused, and the exact npm versions are still absent. If any state changed, stop and re-confirm the plan.
2. Inspect the current release workflow trigger. In this repository, `.github/workflows/release.yml` uses `workflow_dispatch`; a tag alone does not publish packages.
3. After approval, push the release commit to the default branch, create an annotated tag pointing at that exact commit, and push the tag. Verify the remote default branch still points to the release commit before dispatching any workflow. Create the GitHub Release from the tag with notes matching the approved changelog.
4. Trigger the actual repository publish workflow (currently `gh workflow run Release --ref main`) only after verifying its target ref is the approved release commit on the default branch. Monitor the run to completion; report its URL and each publish/smoke-test result.
5. Verify each expected npm package version and the GitHub Release/tag. If the workflow fails or only some packages publish, stop, inspect logs and registry state, and report precisely. Do not force-push, retag, manually publish around the workflow, or retry a failed external publication without user direction.

## Completion report

Report:

- root tag/version and release commit;
- each affected package's old and new version (and unaffected packages);
- breaking API changes by package, or “none identified”;
- changelog/manifests changed;
- build, lint, test, and package validation results;
- whether GitHub/npm publication was authorized, and links/status if completed;
- any remaining blockers.
