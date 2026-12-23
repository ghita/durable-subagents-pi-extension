# Changelog

## [0.8.0] - 2026-12-23

### Added

- Workflow runs now show phases and agent lifecycle progress in the footer, and `/agents install` includes the new `repo-tour` workflow.

## [0.7.3] - 2026-12-21

### Added

- Save completed web-research runs as collision-safe JSON and Markdown artifacts, including the agent-call trace, run settings, usage, evidence gaps, and source dispositions; the workflow returns the artifact paths and core report data.
- In `web-research` preserve planner-deferred research tasks and report when configured follow-up limits leave coverage uncertain.

### Changed

- Refresh the packaged user-global `web-research` workflow on `/agents install` and refresh a uniquely identified packaged `researcher` preset from the shipped definition.
- In `web-research` verify every valid, unique reported source URL and retain every reachable source for synthesis; rate-limited URLs are reported as unverified.

### Breaking changes

- The `web-research` workflow response no longer includes `agentCalls` or `unavailableSources`; the full trace and source dispositions are available in the saved JSON artifact.
- `/agents install` now replaces a uniquely identified existing `researcher` preset with the packaged definition. Duplicate definitions are left untouched.

## [0.7.2] - 2026-12-21

### Fixed

- Declare `typebox` as a production dependency so the standalone Herdr pane renderer can resolve its runtime imports in installed extensions.

## [0.7.1] - 2026-12-20

### Added

- Bound named and workflow-private agent runs with configurable per-run turn limits and Bash command timeouts; presets can override the default turn limit.

### Changed

- Require safe positive integers for turn limits and raise the default hard cap for Bash command timeouts to 300 seconds.

## [0.7.0] - 2026-12-19

### Added

- Track managed-agent usage in the owning Pi session and report usage by agent, provider, and model, including usage from private workflow agents.
- Make project, user-configured, default, and bundled skills selectable by agent presets, and include extension-registered custom tools in agent tool selection.
- Add a bundled web-research workflow and researcher preset, backed by the new `@ghita-m/pi-durable-tools` package.
- Give parallel research agents distinct assignments, clarify underspecified questions, and support bounded follow-up rounds.

### Changed

- Validate web-search setup before starting research and prioritize reachable sources during synthesis.
- Verify research citations against tool results and reject incomplete source reports.

### Developer tooling

- Add build, package-validation, and publishing support for the durable-tools workspace package.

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
