# Development Rules

## Conversational Style

- Answer the question first. Keep the response short, direct, and technical.
- State whether you agree or disagree before describing a change in response to feedback.
- Use concrete behavior and short examples instead of abstract summaries.
- Define unavoidable project jargon before using it.
- Do not use fluff, emojis, or cheerful filler in code, commits, issues, or PR comments.

## Project Map

- `src/` contains the Pi extension, Pi adapters, observers, preset handling, report delivery, and user-facing commands.
- `packages/pi-durable-subagents/` contains the reusable Node.js managed-agent runtime. It must not depend on Pi coding-agent APIs.
- `packages/agent-workflows/` contains backend-independent workflow orchestration.
- `packages/pi-durable-tools/` contains reusable Durable-native public tools.
- `test/` contains extension and integration tests.
- `GLOSSARY.md` is the source of truth for project terminology.
- `README.md` describes the extension, while package READMEs describe their independently published APIs.

## Architecture and Ownership

- Keep reusable packages independent of Pi-specific services and APIs.
- Keep Pi-specific adapters, display observers, session storage, model bridging, and report delivery in `src/`.
- Keep workflow folder trust and approval behavior at trust boundaries. Never bypass or weaken them without an explicit requirement.
- Put public package implementation behind `src/index.ts` and publish built output through `dist/` and the package exports.
- Reuse existing runtime, workflow, observer, and package patterns before introducing a new pattern.
- If a design deviates from a sibling implementation, explain why.

## Terminology

- Use the canonical terms in `GLOSSARY.md`.
- Distinguish:
  - managed agents from workflow subagents;
  - incoming messages from outgoing reports;
  - workflow definitions from workflow runs;
  - project-local workflow approval from workflow execution.
- Do not invent synonyms for established domain terms.
- Update `GLOSSARY.md` before introducing a new concept that can recur across code or documentation.

## Code Quality

- Read files in full before wide-ranging changes, before editing files you have not fully inspected, and when asked to investigate or audit. Do not rely on search snippets for broad changes.
- Before recommending a fix design, check how sibling implementations (other adapters, providers, commands) handle the same concern, and follow that pattern. If you deviate, say why.
- No `any` unless absolutely necessary.
- Never tell the members of a typed union apart with `in` (`"report" in entry`): make it a tagged union (a `kind` field) and switch on the tag. `in` is only for values of unknown type at a trust boundary (wire input, files, Node errors), for feature detection, and for stored or frozen wire formats that a version bump would have to change (say so in a comment).
- No runtime checks of values whose types TypeScript already guarantees (no `typeof`/`instanceof`/`Array.isArray`/shape guards on typed parameters, typed callback results or typed declarations). Validate only at decided trust boundaries (wire input, schema-checked arguments and params).
- Never compare values by serializing them (`JSON.stringify`, canonical JSON, a joined text key): it allocates on every comparison, also when nothing changed. Compare by identity where the value is shared, else field by field (a set of names: same size and each name in the other). Where a text key is unavoidable (a `Map` key), build it once and keep it.
- Inline single-line helpers that have only one call site.
- Check node_modules for external API types; don't guess.
- **No inline imports** (`await import()`, `import("pkg").Type`, dynamic type imports). Top-level imports only.
- Never remove or downgrade code to fix type errors from outdated deps; upgrade the dep instead.
- Always ask before removing functionality or code that appears intentional.
- Do not preserve backward compatibility unless the user asks for it.


## Build and Validation

- After code changes, run `npm run check`.
- It performs pinned-dependency validation, incremental root typechecking across the extension and workspace sources, and linting.
- Run `npm run build` when work needs rebuilt `dist/` output.
- Normal workspace builds should not clean output; package clean operations belong in publish/check scripts.
- Run the narrowest relevant tests for behavior or regression changes.
- Run package-specific validation for public package or manifest changes:
  - `npm run check:runtime-package`
  - `npm run check:workflows-package`
  - `npm run check:tools-package`
- Run `npm test` only when requested or when the repository workflow requires a full test run.
- Do not claim a check or test passed unless it was run.

## Git Safety

- Never commit unless the user explicitly asks.
- Only stage files changed for the current task.
- Leave unrelated untracked files untouched.
