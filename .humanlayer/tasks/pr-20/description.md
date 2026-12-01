## Why the change

Factory intake previously did not check whether an issue already had an open linked PR, so it could start duplicate work; this change adds a read-only preflight and pauses for the user's direction.

## Special things to note

- Cross-repository PR references are resolved and verified by URL rather than number.

## Change outline

Issue intake now follows this control flow:

```text
issue accepted
  read issue and timeline
  for each cross-referenced PR
    view by source URL
    verify returned URL
  if linked PR is open
    report PR details
    ask user; stop
  else
    continue intake
```
