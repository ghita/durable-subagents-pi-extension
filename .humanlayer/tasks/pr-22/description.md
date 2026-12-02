## Why the change

Treating an empty preset ID as omitted preserves name-based preset selection and generic fallback while still rejecting misspelled explicit IDs.

## Special things to note

- Non-empty unknown or invalid explicit preset IDs still fail before agent creation.

## Change outline

Empty IDs now use the same name-match-then-generic path as an omitted ID.

```text
if explicit preset ID is non-empty
  validate it and fail if missing or invalid
else
  select a preset matching the agent name, if any
  otherwise use the generic default
```

```text
src/
└── agent-service.ts                     # normalize empty IDs before preset selection
test/
└── agent-service.integration.test.ts    # cover matching, generic fallback, and fail-closed behavior
```
