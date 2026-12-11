# Release and published-package scripts

These scripts run the npm publication and post-publication smoke checks used by the GitHub release workflow and available locally.

## Release flow

```text
Build and clean-install-test the reusable packages
  -> look up each exact name@version on npm
  -> publish missing runtime and workflow packages
  -> publish the extension after its workflow-package dependency
  -> wait up to five minutes for exact extension visibility
  -> install latest Pi in a temporary directory
  -> install the exact extension package in a temporary Pi agent directory
  -> verify /agents command, /agents help, and /agents workflows through Pi RPC
  -> clean temporary files and Pi process
```

Publication happens before smoke testing. A smoke failure makes the workflow red, but it does not undo npm publication.

## Scripts

- `npm-release.mjs` — shared exact-version lookup, transient-network retry, overall polling deadline, and conditional publish behavior.
- `publish-runtime-if-needed.mjs` — reads `packages/pi-durable-subagents/package.json` and publishes that runtime only if the exact version is absent.
- `publish-workflows-if-needed.mjs` — reads `packages/agent-workflows/package.json` and publishes the reusable workflow package only if the exact version is absent.
- `publish-extension-if-needed.mjs` — reads the root `package.json` and publishes the Pi extension only if the exact version is absent.
- `check-workflows-package.mjs` — packs the standalone package, installs the tarball into an isolated npm prefix, then verifies ESM exports and TypeScript declarations without Pi or Durable.
- `published-npm-smoke.mjs` — waits for npm visibility, installs a temporary latest Pi CLI and exact extension package, then verifies `/agents`, `/agents help`, and `/agents workflows` through RPC.
- `npm-release.d.mts` and `published-npm-smoke.d.mts` — declaration stubs for script imports used by TypeScript tooling.

## Local commands

```sh
npm run check:workflows-package
npm run publish:runtime-if-needed
npm run publish:workflows-if-needed
npm run publish:extension-if-needed
npm run smoke:published-npm
```

The publish commands use npm authentication and may publish packages. The smoke command only reads npm metadata and package content, but it installs Pi and the extension in temporary locations.

## Isolation

The smoke test does not use the user's normal Pi installation or agent directory:

- Pi is installed under an OS temporary directory.
- `--agent-dir` points at another temporary directory.
- Provider credentials and common secret variables are not inherited by npm or Pi subprocesses.
- RPC mode uses `--no-session` and `--no-approve`.
- The temporary process and directory are cleaned after success or failure.

A normal npm cache may remain outside the temporary directory; it is not used for Pi identity or settings.

## Smoke expectations

The smoke test verifies the published package only, with no model call:

1. `get_commands` contains an extension command named `agents`.
2. Sending `/agents help` produces a handled RPC response.
3. The extension emits a help notification containing `Manage persistent named background agents` or `/agents help`.
4. Sending `/agents workflows` is handled and returns the package-backed untrusted project-folder listing.

It also records the resolved latest Pi CLI version and the exact npm package spec in workflow logs.
