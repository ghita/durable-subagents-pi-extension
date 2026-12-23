# Start Factory Specification

## Intent

Coordinate an issue- or direct-task implementation from user-approved scope through independent review, leaving the verified branch local for the user to publish, while keeping the current Pi session as Feature Owner.

## Scope

In scope:
- Intake, workspace protection, implementation delegation, independent review, bounded fixes, verification, and user reporting.
- Evidence-backed claims about acceptance criteria, checks, and generated artifacts.

Out of scope:
- Selecting work or making product decisions for the user.
- Pushing branches/tags or creating/updating GitHub pull requests.
- Treating agent completion reports as proof of checks that cannot be inspected.

## Users And Trigger Context

- Primary user: repository maintainer.
- Common requests: implement a GitHub issue or direct task through the feature factory.
- Do not trigger for a request to implement without the issue-to-PR factory workflow unless the user asks for it.

## Runtime Contract

- `SKILL.md` is the authoritative runtime procedure; `.pi/prompts/implement-ticket.md` mirrors the issue implementation prompt.
- Implementation reports include exact check commands and outcomes, skipped checks and reasons, and acceptance-criterion evidence for non-trivial tasks.
- Artifact-producing tasks report artifact paths, inputs, and whether the artifact itself was inspected or smoke-tested. Retain outputs only when safe and permitted.
- The Feature Owner verifies branch, commit, status, diff, and available evidence; unavailable evidence remains explicitly unverified.
- Keep task commits local. Never push branches/tags or create/update a pull request as part of the factory process.
- Final reports distinguish implemented, partial, not implemented, and unverified criteria; include local branch and final commit; state that no push or PR creation occurred. Never claim checks, review, or publication that did not occur.

## Source And Evidence Model

Authoritative sources:
- User-approved issue or task scope.
- Repository instructions, source, tests, and current branch state.

Improvement sources:
- Human-reviewed factory sessions and outcomes, used to identify gaps in reporting and verification.

Data that must not be stored in this skill:
- Credentials, secrets, customer data, or session-specific private identifiers.

## Reference Architecture

- `SKILL.md`: complete runtime workflow and safety boundaries.
- `SPEC.md`: maintenance contract and evidence model.
- `.pi/prompts/implement-ticket.md`: issue-specific implementation prompt; keep reporting requirements aligned with the skill.
- No runtime references or scripts are currently needed.

## Validation

- Run the Skill Writer quick validator against this skill directory.
- Run `git diff --check` and manually compare the reporting requirements in `SKILL.md` and `.pi/prompts/implement-ticket.md`.
- Confirm report claims remain proportional to available evidence; do not require the Feature Owner to rerun every check when evidence is inspectable.

## Known Limitations

- Agent-reported commands and outcomes are not independently verified merely because they appear in a report.
- Some environments cannot preserve or expose build outputs; in that case, report artifact validation as unavailable or unverified.
- Because the factory does not push, opening a PR is a separate user-controlled publication step.

## Maintenance Notes

- Update `SKILL.md` and `.pi/prompts/implement-ticket.md` together when the runtime reporting contract changes.
- Update this specification when the evidence model, verification expectations, scope, or limitations change.
- Keep examples and reports free of secrets and private identifiers.
