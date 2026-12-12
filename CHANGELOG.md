# Changelog

## [0.6.1] - 2026-12-12

### Added

- Show live progress for project workflow runs started from `/agents workflows run` and the `agent_workflow` tool.

## [0.6.0] - 2026-12-12

### Added

- Add project-local `/agents` workflows with explicit folder approval, safe snapshot-based module loading, and a standalone `@ghita-m/agent-workflows` package.
- Add awaitable, request-scoped agent reports with explicit faulted outcomes.
- Add the `project-counts` example workflow and workflow authoring documentation.

### Changed

- Improve report delivery and validate report outcomes after rebasing.

### Developer tooling

- Add clean-install checks for the standalone workflow package and expand release validation and published-package smoke tests.
- Run CI checks on pushes to `main`.

## [0.5.0] - 2026-12-05

### Added

- Add a shared managed-agent activity feed to Herdr workspace panes, including live work-period updates and restoration of the displayed activity after a pane or session is reopened.
- Extract the reusable Node.js managed-agent runtime into the independently versioned `@ghita-m/pi-durable-subagents` package, with published API documentation.

### Changed

- Move Herdr and Pi preset metadata to a separate client-owned Durable document; runtime state now uses document version 2 without v1 migration.
- Treat an empty preset ID as omitted, and fail closed when a requested agent preset is missing.

### Fixed

- Keep activity state scoped to the current conversation, reject stale state after agent removal, and synchronize pane restoration with the activity feed.
- Sanitize projected tool names and keep the Herdr activity observer current during bursts of updates.

### Developer tooling

- Add the `start-factory` workflow for taking an issue through implementation and review, with linked-PR preflight checks during issue intake.
- Add Oxlint-based checks, including project-specific anti-slop rules, and upgrade vulnerable dependencies.
- Add CI and publishing workflow support for the extracted runtime package.

## [0.4.0] - 2026-12-01

- Add managed-agent activity observers for Terminal Herdr workspace panes and herdr.app child renderer terminals.
- Gate activity until work starts and poll only while display observers are active.

## [0.3.0] - 2026-11-28

- Discover and validate recursive agent preset definitions.
- Bundle Scout and Review presets, with an explicit additive install command and Code Mode support.
- Create the durable SQLite sidecar lazily and resume existing managed-agent state on session startup ([issue #3](https://github.com/ghita/durable-subagents-pi-extension/issues/3)).

## [0.2.0] - 2026-11-26

### Highlights

- **Bounded Herdr agent panes:** Agent displays now share a configurable per-tab pane budget (default: 3). Active agents get priority; idle panes can be reused, and tracked panes are reconciled on resume.
- **Opt-in OpenTelemetry:** Export managed-agent traces and metrics over OTLP HTTP/protobuf or gRPC. Telemetry is disabled by default; see the [telemetry guide](https://github.com/ghita/durable-subagents-pi-extension/blob/main/docs/telemetry.md) for setup and data-handling details.
- **More reliable reporting and runtime handling:** Improved report delivery and startup error handling, with additional tests around agent lifecycle and pane recovery.
- **Release automation:** Added CI checks and an npm publishing workflow with provenance.
