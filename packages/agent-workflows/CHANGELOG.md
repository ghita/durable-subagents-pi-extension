# Changelog

## 1.2.0

- Added invocation-scoped progress observers with sequenced run and agent lifecycle, phase, log, and backend activity events.
- Made agent presets optional so workflows can use the host backend’s default agent configuration.

## 1.1.1

- Register the validated `defineWorkflow` helper on `globalThis` using `Object.assign`.

## 1.1.0

- Release completed agent handles when their report resolves to `null`, so workflow cleanup only cancels work that is still outstanding.

## 1.0.0

- Initial independently publishable project-local workflow discovery, trust management, execution, and host-supplied agent backend package.
