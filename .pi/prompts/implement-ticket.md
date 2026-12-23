---
description: Implement a GitHub issue, review it with an agent, and leave the verified branch local for the user to publish
argument-hint: "[issue-number-or-url]"
---

Implement a GitHub issue, independently review it, and leave the verified task branch local for the user to publish. Do not push the branch or create a pull request. Issue input, if supplied: `$ARGUMENTS`.

## 1. Identify and understand the ticket

- If an issue number or URL was supplied, use it. Otherwise ask which GitHub issue to implement; you may show a short list of open issues from the current repository with `gh issue list` to help the user choose. Do not choose a ticket on the user's behalf.
- Confirm the repository from the Git remote and that `gh` can access it. Fetch the issue with `gh issue view` and read its title, description, comments, labels, and linked context relevant to acceptance criteria.
- Summarize the requested behavior and acceptance criteria. Ask the user about ambiguities or decisions that materially affect scope before coding. Do not invent requirements.

## 2. Protect the working tree and prepare a branch

- Inspect `git status --short --branch`, current branch, remotes, and default/base branch before making changes.
- Preserve all pre-existing work. Never discard, reset, clean, stash, overwrite, or include unrelated user changes in a commit. If existing changes could conflict, prevent isolating the ticket, or make it unclear what belongs in the task, stop and ask the user how to proceed. Do not switch branches with uncommitted work unless it is safe and the user agrees. Never push the task branch or tags to `origin` or any other remote.
- For every issue or direct-task workflow, first fetch the remote's default branch (for example, `git fetch <remote> <default-branch>`) before setting up or validating the task branch. Fetch only: do not pull, merge, rebase, or otherwise update the user's current branch. Use the freshly updated remote-tracking default branch (for example, `<remote>/<default-branch>`) as the base. If the user has already prepared a task branch, verify that it is dedicated to this task and that the freshly fetched default-branch tip is an ancestor of its current `HEAD` (for example, with `git merge-base --is-ancestor <remote>/<default-branch> HEAD`). If the branch is stale or this cannot be verified, stop and ask the user; do not pull, rebase, modify the branch, or silently switch branches. If no task branch is prepared, create it from the freshly updated remote-tracking default branch, using `issue/<number>-<short-kebab-title>` for an issue or `task/<short-kebab-title>` for a direct task. Do not force-push, rewrite published history, or push directly to the base branch. If branch setup would risk existing work or diverge from repository conventions, ask first.
- Follow repository instructions and conventions. Keep the implementation focused on the ticket.

## 3. Implement and verify

- Trace the relevant code paths, implement the acceptance criteria, and add or update appropriate tests.
- Run the relevant tests, checks, and builds. Before marking implementation complete or creating the implementation commit, run both `npm run typecheck` and `npm run lint`; if either fails, fix the implementation or report the blocker and do not commit or mark the implementation complete. Report each check with its exact command, pass/fail result, and relevant count or concise outcome. Identify checks not run and why, and distinguish targeted checks from full-suite checks; never claim an unrun check passed. Redact secrets and sensitive values from commands and output.
- For non-trivial tickets, map each acceptance criterion to implementation evidence (file/path and relevant symbol or line) and verification evidence. Mark each criterion `implemented`, `partial`, `not implemented`, or `unverified`; do not imply that code presence proves runtime behavior.
- If the task produces a package, binary, generated output, or other artifact, report its exact path, relevant input(s), and the build/smoke-check command and result. When safe and permitted, keep outputs needed for owner/reviewer verification available until that verification is complete, preferably outside the source tree. Do not retain or expose secrets or sensitive data. Say explicitly if no artifact was produced or checked.
- Review the diff yourself for scope, correctness, and accidental changes. Ensure only ticket-related changes are eligible for the PR.
- Commit the implementation locally in a clearly named task commit once it is verified and safely isolated. Prefix every commit subject with the branch slug (the portion after either `issue/` or `task/`), for example `16-add-factory: implement workflow`. Apply this convention to the implementation commit and every review-fix commit. Do not include unrelated pre-existing changes, and do not push the branch or tags.

## 4. Obtain an independent code review and address confirmed issues

- Start a separate code-review agent using the durable subagent `review` preset (for example, `/agents spawn review -- Review the current issue branch diff against its base for correctness, regressions, security, and missing tests. Return only actionable findings with file/line evidence and severity.`). Wait for its completed report before proceeding. If the review agent/preset is unavailable, explain the blocker and ask whether to proceed without the requested independent review; do not imply an agent reviewed it.
- Evaluate every finding against the ticket and code. Fix findings only when they identify a real issue; do not apply speculative suggestions or scope-expanding preferences. If you reject a finding, record a concise reason.
- For each fix round, send confirmed findings to a **fresh `factory-implement` agent in a clean context**, not the agent that made the previous changes. Give it the approved task and acceptance criteria, repository instructions and relevant context, the current branch and base, the current diff, and the confirmed findings with review evidence. Require it to inspect the current state independently rather than rely on the previous implementer's account; it continues work on the existing task branch.
- Make **a separate git commit for each confirmed code-review fix**. Keep each commit limited to one independently addressable fix, run relevant checks for it, rerun `npm run typecheck` and `npm run lint` before each fix commit, and use a descriptive message. If either required check fails, do not commit or mark the fix complete. Never combine multiple review fixes into one commit. Do not make empty commits for rejected or invalid findings.
- Bound review fixes to **two rounds**. After confirmed fixes from the initial review, ask the same review agent to re-check the updated diff. If that second review has no confirmed findings, finish. If it has confirmed findings, send them to a fresh `factory-implement` agent in a clean context for the second and final fix round, with a separate commit per independently addressable fix, then ask the same reviewer for a final review. If the final review still finds confirmed issues, stop and ask the user for direction; do not start a third fix round. If the initial review has no confirmed findings, do not request another review.
- If a finding cannot safely be resolved, stop and discuss it with the user rather than hiding it. Run the full relevant verification again after the final fixes, and inspect the final branch diff and commit list. Keep the implementation commit and review-fix commits distinct. In your report, give exact commands and outcomes for checks you ran, identify skipped checks and reasons, and distinguish your reported results from anything independently rerun by the Feature Owner. For generated artifacts, state the path and whether the artifact itself—not only its source or build script—was inspected or smoke-tested.

## 5. Leave publication to the user

- Do not run `git push` (including `--set-upstream`), push tags, invoke the **visual-pr** skill, or create/update a GitHub PR. Do not perform remote publication as part of this task.
- Leave the reviewed task branch and commits local. Report the branch name and final commit so the user can inspect and publish it separately.
- If the user later asks to publish, treat that as a separate request and obtain any required confirmation before performing remote writes.

## 6. Report back

Summarize the issue and implementation, local branch, implementation commit and each review-fix commit, all review outcomes (including the final review when performed), findings fixed or declined (with reasons), verification run/results, and any remaining limitations or blockers. For material acceptance criteria, distinguish implemented, partial, not implemented, and unverified behavior. Name generated artifact paths and state whether each was inspected or smoke-tested. State that no branch was pushed and no PR was created. Never claim verification or review that was not performed.
