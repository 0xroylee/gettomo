# @gettomo/daemon agent guide

## Module owners

| Area | Owner |
| --- | --- |
| CLI `daemon` command options, background spawn, and `requestStop` deadline loop | `src/index.ts` |
| Lock-gated coordinator loop, Paseo directory subscription, scheduled jobs, queued `@team` runs | `src/coordinator.ts` |
| `coordinator.db` schema validation, migrations, and `coordinator.lock` single-instance election | `src/state.ts`, `test/state.test.ts` |

## Invariants

1. **Byte-identical rollback on damaged state.** Validate every required table, column, singleton row count (`COUNT(*) === 1` on `control`), bi-directional field invariant (`(instance === null) === (pid === null)`, non-blank `instance`, positive integer `pid`, `instance === null` implies `cwd === null`, `stopped` in `{0, 1}`), and `\p{Cc}`-free absolute path inside a single `BEGIN IMMEDIATE` transaction before any migration commits. Any invalid v1, v2, or v3 state must roll back with zero byte changes on disk and report `blocked` (exit 4).
2. **Lock hierarchy and wall-clock deadlines.** Probe `coordinator.lock` with `busy_timeout = 0` when already inside `coordinator.db`'s immediate transaction so status probes never hold the database write lock across sleep intervals. Inside `start` and `stop` deadline loops, cap `coordinator.db` `busy_timeout` to remaining wall-clock time, re-check elapsed time after each snapshot, compare `instance` IDs on every poll so concurrent replacements fail or succeed immediately without waiting out the deadline, and map `SQLITE_BUSY` contention in polling loops to `conflict` (exit 5) rather than `blocked`.
