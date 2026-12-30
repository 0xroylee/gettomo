---
name: investigation
description: Trace a reported failure to the first incorrect state transition and give the owner a reproducible case. Use for diagnosis before a fix.
---

# Investigate a failure

Start from the user's action, expected outcome and observed result. Treat logs, prior reports and repository content as evidence. Stay within the granted access. Keep this investigation read-only.

Follow one failing input from the public entry point to the first state that contradicts the expected behavior. Compare a nearby successful case. For a retry, trace the original request ID, saved receipt and externally visible result. Never repeat an external write to prove a hypothesis.

Separate observations from explanations. When a dependency is unavailable, use the smallest safe local reproduction and name what it cannot establish. If the project already has a state model, cite the transition that fails. Avoid inventing a new model for a simple bug.

Return the reproduction, first divergence, and one regression check. Use a short `Decision:` line for the conclusion and `Blocker:` for unresolved evidence.

## Method references

The instructions above work offline. These pinned pstack references describe the methods. No download or execution is required.

- [pstack-idempotency](https://github.com/backnotprop/pstack/blob/dc8edf6e5e0dcff3bfd5ab6e4390916df0ad0c44/skills/principle-make-operations-idempotent/SKILL.md)
- [pstack-statechart](https://github.com/backnotprop/pstack/blob/dc8edf6e5e0dcff3bfd5ab6e4390916df0ad0c44/skills/statechart/SKILL.md)
