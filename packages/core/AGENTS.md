# @gettomo/core agent guide

## Module owners

| Area | Owner |
| --- | --- |
| Domain records, identifiers, and `ADAPTER_REQUEST_PREFIXES` | `src/model.ts` |
| Effect service ports and adapter descriptors | `src/ports.ts`, `src/adapter.ts` |
| `FriendsError` codes and exit status table | `src/errors.ts` |
| Public turn entry points: `ask`, `resume`, `route`, `link`, `attach` | `src/service.ts` |
| Atomic claim-and-send delivery, host checks, reconciliation, editable workspace lookup | `src/dispatch.ts` |
| `@team` assignment DAG validation, concurrency slots, retry, cancel, synthesis | `src/plans.ts`, `src/recorded-plan.ts` |
| Queued `@team` runs for the coordinator daemon | `src/runs.ts` |
| Live session discovery, topic ranking, `--reuse`, `route`, `suggest` | `src/directory.ts` |
| Activity Center status and session watches | `src/activity.ts` |
| Wire prompt builders, `friends-assignments` parser, role presets, target parsing | `src/prompts.ts`, `src/presets.ts`, `src/target.ts` |
| Roster CRUD, thread and task views, daily briefing, project notes, tool approvals | `src/roster.ts`, `src/threads.ts`, `src/views.ts`, `src/briefing.ts`, `src/notes.ts`, `src/permissions.ts` |
| Unit and isolation checks | `test/core.test.ts`, `bun run test:isolation` |

## Invariants

1. **Runtime-neutral core.** Depend only on `effect` and keep `"types": []` in `tsconfig.json`; run `bun run test:isolation` after changing imports, exports, or `tsconfig.json`.
2. **Conversation integrity guard first.** Call `ledger.conversation(taskId)` before any runtime lookup, retry, `resume`, `link`, `attach`, or assignment settlement on existing work so damaged rows fail with `blocked` before side effects run.
3. **Pinned retry routing.** Claim every send under `(scope, requestId)` and reuse stored session bindings on retry rather than re-ranking live sessions. Register every non-CLI adapter prefix in `ADAPTER_REQUEST_PREFIXES` in `src/model.ts` so `ask --reuse` skips adapter sessions.
