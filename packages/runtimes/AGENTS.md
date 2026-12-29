# @gettomo/runtimes agent guide

## Module owners

| Area | Owner |
| --- | --- |
| Paseo WebSocket client, timeline tail verification, pending tool approvals | `src/paseo-runtime.ts`, `src/tool-permission.ts` |
| Terminal runtimes for `orca`, `herdr`, and `rex`, host launcher, `<host>.db` store, ticket worker | `src/terminal-runtime.ts`, `src/terminal-host.ts`, `src/terminal-store.ts`, `src/terminal-worker.ts` |
| Editable session Git worktrees and `gettomo deliver` branch / PR flow | `src/worktree.ts`, `src/delivery.ts` |
| Deterministic offline runtime for tests and sandboxes | `src/scripted-runtime.ts` |
| Unit tests and live Paseo plans | `test/runtimes.test.ts`, `test/paseo-live-plan.ts`, `test/paseo-live-support.ts` |

## Invariants

1. **One-use ticket handoff on terminal hosts.** Launch terminal workers with a pending ticket ID only, claim the row inside `<host>.db` under a write lock, and record structured provider completion with the verified provider session ID; never pass prompt text in shell arguments or scrape terminal panes.
2. **Pinned session access and worktrees.** Remote Paseo refuses `edit` turns. Local Paseo and terminal `edit` sessions run inside the dedicated Git worktree recorded and re-verified by `src/worktree.ts`, and follow-ups check both recorded access and head execution order before sending.
