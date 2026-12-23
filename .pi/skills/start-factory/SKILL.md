---
name: start-factory
description: Start and coordinate the repository's issue-to-implementation factory. Use when the user wants a GitHub issue or direct task implemented, independently reviewed, and left on a verified local branch for the user to publish.
---

# Start the feature factory

Act as the **Feature Owner in the current Pi session**. Do not delegate ownership to a Foreman or other coordinator agent. You are responsible for intake, preflight, assigning implementation and review, evaluating findings, and reporting blockers. Do not select work or make product decisions for the user.

## 1. Intake: issue or direct task

Determine whether the user supplied a same-repository GitHub issue number/URL, a direct task, both, or neither.

- If both an issue and a direct task were supplied, ask which one to run and wait. Do not combine them implicitly.
- If neither was supplied, ask whether the user wants to provide an issue or a direct task. You may offer a concise list of open issues from this repository as choices; never select one for the user.
- Accept only an issue belonging to the current repository. Establish the repository from its Git remote and verify issue URLs/numbers against it.
- Read issue details, comments, and linked context relevant to acceptance criteria using GitHub read access. For an issue, before preparing a task branch or starting implementation work, check its timeline with `gh api repos/{owner}/{repo}/issues/{number}/timeline --paginate`. Find `cross-referenced` events whose `source.issue.pull_request` is present, deduplicate by `source.issue.html_url`, and verify each PR's current details with `gh pr view <source.issue.html_url> --json number,title,state,url,headRefName,baseRefName`. Confirm the returned `url` corresponds to that timeline source URL before trusting its details; if it does not, report the mismatch and stop. If any linked PR is open, report its number, title, state, URL, head branch, and base branch, then stop and ask whether the user wants to inspect/use that PR or explicitly proceed with new work. Do not prepare a branch or begin implementation until the user decides; never silently duplicate implementation. If no linked PR is open, continue normal intake; mention relevant closed or merged linked PRs when useful. If the timeline or PR details cannot be read, report the failure and stop rather than assuming no linked PR exists. Keep all GitHub operations read-only.
- Summarize the task and ask about material ambiguities before implementation. Do not edit issues, add comments, or otherwise write to GitHub.
- If the issue is closed, explain that and ask the user to confirm before proceeding. A closed issue is not authorization by itself.
- For a direct task, restate its scope and acceptance criteria and ask about any material ambiguity.

## 2. Strict capability preflight — before implementation

Do not start implementation until every item below is confirmed. If any item is missing, unavailable, or cannot be verified, stop and tell the user exactly what is missing. Do not work around a failed preflight by using the current session or another agent as a substitute.

1. The **user-global** `factory-implement` agent exists and has `read`, `write`, `edit`, and `bash` tools enabled, plus Code Mode enabled. Verify the global configuration/agent definition, not merely a similarly named project-local agent or a claimed capability.
2. The `review` agent/preset is available for an independent read-only review.
3. GitHub CLI/repository access supports the required read operations for this repository (including reading the selected issue, when applicable).

Do not probe, test, or request GitHub write access during preflight. This workflow is local-only after read-only issue intake: never push branches/tags or create/edit GitHub issues or pull requests.

## 3. Protect the workspace and prepare the task

Before changing files, inspect `git status --short --branch`, the current branch and remotes, the default/base branch, and the relevant diff—including untracked files. Read repository instructions and relevant code. Preserve all pre-existing work: never discard, reset, clean, stash, overwrite, or stage unrelated files. If changes conflict with the task or cannot be safely separated, stop and ask the user.

For every issue or direct-task workflow, first fetch the remote's default branch (for example, `git fetch <remote> <default-branch>`) before setting up or validating the task branch. Fetch only: do not pull, merge, rebase, or otherwise update the user's current branch. Use the freshly updated remote-tracking default branch (for example, `<remote>/<default-branch>`) as the base. If the user has already prepared a task branch, verify that it is dedicated to this task and that the freshly fetched default-branch tip is an ancestor of its current `HEAD` (for example, with `git merge-base --is-ancestor <remote>/<default-branch> HEAD`). If the branch is stale or this cannot be verified, stop and ask the user; do not pull, rebase, modify the branch, or silently switch branches. If no task branch is prepared, create one from the freshly updated remote-tracking default branch. Name it `issue/<number>-<short-kebab-title>` for an issue, or `task/<short-kebab-title>` for a direct task. Do not switch branches unsafely with pre-existing work. The commit slug is the portion after `issue/` or `task/`; prefix every implementation and review-fix commit subject with that slug (for example, `16-add-factory: implement workflow`).

## 4. Fresh implementation

Assign implementation to a **fresh** `factory-implement` agent. Give it the user-approved task and acceptance criteria, repository context, branch/base conventions, and any explicit user decisions. For an issue-based task, also give it the canonical issue URL. Require it to:

- independently run `gh issue view <canonical-issue-url> --json title,body,comments,labels,state,url` before editing and read the complete result plus relevant linked context; do not rely only on the Feature Owner's summary;
- compare the issue and relevant context with the assigned acceptance criteria. If the issue is inaccessible or materially differs from the assignment, stop and report the discrepancy to the Feature Owner before editing. Treat GitHub issues as read-only;
- for a direct task, use the Feature Owner-approved task specification instead of looking up an issue;
- read repository instructions and trace the relevant implementation before editing;
- preserve pre-existing changes and limit edits/staging/commits to task files;
- add or update appropriate tests, run relevant checks, and inspect its diff;
- report verification as evidence, not just a success claim: for each check give the exact command, pass/fail result, and relevant count or concise outcome; identify checks not run and why, and distinguish targeted checks from full-suite checks. Redact secrets and sensitive values from commands and output;
- for non-trivial tasks, map each acceptance criterion to implementation evidence (file/path and relevant symbol or line) and verification evidence; mark criteria `implemented`, `partial`, `not implemented`, or `unverified` rather than implying code presence proves runtime behavior;
- for tasks that produce packages, binaries, generated files, or other artifacts, report the exact artifact path, the relevant input(s), and the build/smoke-check command and result. When safe and permitted, keep outputs needed for owner/reviewer verification available until that verification is complete, preferably outside the source tree. Do not retain or expose secrets or sensitive data. If no artifact was produced or checked, say so explicitly;
- before marking implementation complete or creating the implementation commit, run both `npm run typecheck` and `npm run lint`;
- the implementation agent owns fixing task-related lint failures. Fix findings in task-touched files even when they predate this change; do not hand them back to the Feature Owner or stop after labeling them pre-existing. Make scoped, maintainable fixes and rerun lint. Do not modify protected or unrelated user files, or broadly weaken/exclude lint rules just to get a green check. A narrowly scoped suppression or exclusion is acceptable only when it represents a deliberate boundary and is authorized by the task or Feature Owner;
- if either required check still fails after task-related findings are fixed, report the exact remaining blocker and do not commit or mark the implementation complete. For failures confined to protected or out-of-scope files, stop and wait for the Feature Owner's direction rather than changing those files;
- make a verified implementation commit using the branch-slug subject prefix;
- not push the task branch or tags, perform the independent review, or publish a PR.

Do not ask a Foreman or owner agent to implement or supervise the implementer. Wait for the implementer's report and verify its branch, commit, status, and diff before requesting review. Check that reported verification and artifact evidence is available and matches the claims. Do not treat a reported pass as independently verified when its command, result, or required artifact cannot be inspected; rerun a critical check if practical, otherwise label it unverified and report the limitation. If the implementation cannot be safely isolated or verified, stop and report the blocker.

## 5. Independent review and bounded fixes

Use a separate `review` agent for the first review. For an issue-based task, give it the canonical issue URL and require it to independently run `gh issue view <canonical-issue-url> --json title,body,comments,labels,state,url` before reviewing, read the complete result plus relevant linked context, and assess the implementation against the issue's acceptance criteria. It must not rely only on the Feature Owner's or implementer's summary. If the issue is inaccessible or materially differs from the assigned acceptance criteria, it must stop and report that to the Feature Owner rather than review against an incomplete or conflicting specification. For a direct task, the reviewer uses the Feature Owner-approved task specification. Then it must inspect the implementation diff against its base for correctness, regressions, security, and missing tests, and return actionable findings with evidence. The reviewer must not edit files or the GitHub issue. Wait for its report; if the reviewer is unavailable, stop and ask the user rather than claiming review occurred.

Evaluate each finding against the task and code. Send only confirmed, actionable findings to a **fresh `factory-implement` agent in a clean context for each fix round**—not to the agent that made the previous changes. Give it the user-approved task and acceptance criteria, repository instructions and relevant context, the current branch and base, the current diff, and the confirmed findings with review evidence. Require it to inspect the current state independently rather than rely on the previous implementer's account; it continues work on the existing task branch. The fresh implementer owns resolving task-related lint and verification failures, including findings in task-touched files that predate the change. It must run relevant checks, inspect the diff, rerun `npm run typecheck` and `npm run lint`, and make a separate branch-slug-prefixed commit for each independently addressable fix only after both required checks pass. Do not hand task-related lint fixes back to the Feature Owner. If a check still fails solely because of protected or out-of-scope files, report the exact blocker and wait for direction; do not modify those files, commit, or mark the fix complete. Do not commit rejected or speculative findings; record concise reasons for rejecting them.

The review-fix process is bounded to **two fix rounds**:

1. If the first review produces no confirmed fixes, finish the review cycle; do not request another review.
2. If confirmed fixes are made, ask the **same reviewer** to review the updated diff (review 2). If that review produces no confirmed fixes, finish the review cycle.
3. If review 2 produces confirmed findings, send them to a fresh `factory-implement` agent in a clean context for the second and final fix round. After those fixes, ask the same reviewer for a final review (review 3). If the final review finds confirmed issues, stop and report them for user direction; do not start a third fix round.

Record concise reasons for rejected findings. If any confirmed finding cannot safely be resolved, stop and ask the user for direction; never hide unresolved issues. Run relevant verification again after fixes and inspect the final status, diff, and commit list. Report checks accurately: give exact commands and outcomes, identify skipped checks and reasons, and distinguish agent-reported results from checks independently verified by the Feature Owner. Never say an unrun check passed. For generated artifacts, report their path and whether the artifact itself—not only its source/build script—was inspected or smoke-tested.

## 6. Leave publication to the user

This factory must not publish the task. Do not run `git push` (including `--set-upstream`), push tags, invoke the `visual-pr` skill, or create/update a GitHub PR. Leave the verified task branch and commits local for the user to inspect and publish separately. In the final report, state that no push or PR creation was performed and give the local branch name and final commit. If the user later asks to publish, treat that as a separate request and obtain any required confirmation before performing remote writes.

## 7. Report to the user

Summarize the selected issue or direct task, local branch and implementation/review-fix commits, all review outcomes (including the final review when performed), checks and results, and any remaining blockers or limitations. Include declined findings and reasons where relevant. For material acceptance criteria, distinguish implemented, partial, not implemented, and unverified behavior. Name generated artifact paths and state whether each was inspected/smoke-tested. State that no branch was pushed and no PR was created. Never claim an independent review, verification, or publication that did not occur.
