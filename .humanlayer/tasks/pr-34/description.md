https://github.com/ghita/durable-subagents-pi-extension/issues/34

## Why the change

Release reruns need to be safe after partial publication, and npm releases should be verified through the actual Pi package-loading path before the workflow exits.

## Special things to note

- Publication remains the first step: this PR cannot undo an npm publish if the post-publish smoke test fails.
- The live published-package/Pi RPC smoke is intentionally not duplicated as a mocked unit test; CI runs it directly after npm availability checks.
- The smoke process uses an allowlisted environment and bounded npm/Pi cleanup deadlines.

## Change outline

```text
Release workflow
├─ exact runtime npm lookup / conditional publish
├─ exact extension npm lookup / conditional publish
├─ wait up to 5 minutes for npm visibility
└─ isolated Pi RPC smoke test
```

```diff
 npm lookup
- throw on every lookup mismatch or publish an existing version again
+ recognize exact versions
+ retry transient registry errors
+ fail persistent lookup errors
+ bound each lookup and the overall polling window

 smoke process
- inherited process environment
+ allowlisted credential-free environment
+ latest Pi CLI in a temporary prefix
+ exact extension installed by `pi install npm:<name>@<version>`
+ RPC `get_commands` and `/agents help` verification
+ SIGTERM grace plus SIGKILL fallback
```

```text
scripts/
├─ README.md                     # release-script responsibilities and local usage
├─ npm-release.mjs              # exact lookup, polling, conditional publish helpers
├─ publish-runtime-if-needed.mjs # runtime publish guard
├─ publish-extension-if-needed.mjs # extension publish guard
└─ published-npm-smoke.mjs       # isolated latest-Pi RPC smoke test

.github/workflows/release.yml   # runs guards before the smoke test
test/published-npm-release.test.ts # lookup, retry, timeout, environment, RPC cleanup tests
