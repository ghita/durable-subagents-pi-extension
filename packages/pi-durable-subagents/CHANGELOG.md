# Changelog

## 1.1.0

- Add request-scoped private `spawnPrivate()` and `cancelPrivate()` primitives; private reports remain available through `waitForReport()` but are excluded from ordinary `pendingReports()` delivery.
- Add `ManagedAgentService.waitForReport()` to await the report for one accepted `spawn()`, `spawnPrivate()`, or `send()` request without changing ordinary `spawn()` and `send()` acknowledgement behavior.

## 1.0.0

- Initial independently publishable Node.js managed-agent runtime package.
- Introduce the v2 `app.durable-subagents` document without v1 migration.
