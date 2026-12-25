# @gettomo/daemon agent guide

## Module owners

| Area | Owner |
| --- | --- |
| CLI `bridge` and `daemon` command options, background spawn, and `requestStop` deadline loop | `src/index.ts` |
| Lock-gated Chat bridge listener loop, paired channel workers, live runtime blocker refresh, queued `@team` runs | `src/coordinator.ts` |
| `coordinator.db` schema validation, migrations, and `coordinator.lock` single-instance election | `src/state.ts`, `test/state.test.ts` |

## Invariants

1. **Slim Chat bridge listener boundary.** `@gettomo/daemon` holds the single-instance home lock, starts paired channel workers, refreshes live in-memory runtime blockers for DM approvals and instant views, and advances queued `@team` runs. Session scheduling, cron jobs, and stall timers belong in the runtimes, never in `coordinator.db`.
2. **Byte-identical rollback on damaged state.** Validate `control` columns, singleton row count (`COUNT(*) === 1` on `control`), bi-directional field invariants (`(instance === null) === (pid === null)`, non-blank `instance`, positive integer `pid`, `instance === null` implies `cwd === null`, `stopped` in `{0, 1}`), and `\p{Cc}`-free absolute `cwd` inside a single `BEGIN IMMEDIATE` transaction before any v1/v2-to-v3 migration commits. Any invalid state must roll back with zero byte changes on disk and report `blocked` (exit 4).
3. **Lock hierarchy and wall-clock deadlines.** Probe `coordinator.lock` with `busy_timeout = 0` when already inside `coordinator.db`'s immediate transaction so status probes never hold the database write lock across sleep intervals. Inside `start` and `stop` deadline loops, cap `coordinator.db` `busy_timeout` to remaining wall-clock time, re-check elapsed time after each snapshot, compare `instance` IDs on every poll, and map `SQLITE_BUSY` contention in polling loops to `conflict` (exit 5) rather than `blocked`.
