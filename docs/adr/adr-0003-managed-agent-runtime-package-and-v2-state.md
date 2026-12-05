---
title: "ADR-0003: Extract the Managed-Agent Runtime and Use v2 Persistence"
status: "Accepted"
date: "2026-12-02"
authors: "Project maintainer"
tags: ["architecture", "managed-agents", "persistence"]
supersedes: ""
superseded_by: ""
---

# ADR-0003: Extract the Managed-Agent Runtime and Use v2 Persistence

## Status

**Accepted**

## Context

Managed-agent execution was implemented inside the Pi extension alongside Pi model/session wiring, preset parsing, Herdr/HC observers, activity presentation, exporter setup, and Pi report delivery. This made a Node.js host depend on `pi-coding-agent` merely to coordinate Durable conversations and reports. The previous `app.durable-subagents` version 1 document also combined execution state with Herdr-owned pane metadata.

## Decision

Publish a Node.js ESM workspace package named `@ghita-m/pi-durable-subagents`, with generated TypeScript declarations and its own version and manual release workflow. The package uses `@earendil-works/pi-durable` as a peer dependency and `@earendil-works/pi-codemode` as a runtime dependency. It owns the managed-agent service, Durable task definitions, Code Mode sandbox, and the execution/report document. It has no dependency on `pi-coding-agent`.

The asynchronous open API accepts caller-provided Durable storage, models, environment, optional telemetry, and additional Durable extensions. Storage ownership transfers at the call; runtime shutdown closes the Harness (and supplied storage) and Code Mode sandbox. Host-owned models, environment, telemetry/exporters, additional extension definitions, and resources owned by those extensions remain host-owned. A failed open attempts cleanup of every runtime-owned resource it acquired.

The Pi extension remains the host adapter. It owns Pi preset parsing and adaptation, model registry bridging and inheritance, SQLite/session storage choice, telemetry exporter configuration, activity feed, Herdr/HC observers, and Pi report transport. Pi/Herdr metadata is persisted separately in `app.durable-subagents-pi`; the runtime document contains no observer or integration state.

The runtime document remains named `app.durable-subagents` and moves to version 2. There is deliberately no v1 migration: opening a sidecar containing v1 state rejects with an actionable error before any v2 document can be initialized. The v2 document is still initialized lazily when the runtime is first used.

## Consequences

- Node.js hosts can install and import the execution service without installing `pi-coding-agent`.
- Hosts must acknowledge reports explicitly after delivery; stable report IDs and pending reports provide at-least-once recovery rather than exactly-once delivery.
- Hosts must close the managed-agent runtime before closing their own model, environment, telemetry exporter, extension resources, or other host-owned dependencies.
- Existing v1 sidecars require explicit operator action and are not transparently upgraded.
- The package can be published independently. CI builds, packs, extracts, and imports its tarball separately from the adapter workspace link.
- Generic activity snapshots and replay boundaries remain part of the service contract; observer-specific persistence belongs to the observer's client-owned document.
