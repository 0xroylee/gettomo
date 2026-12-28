# @gettomo/platform agent guide

## Module owners

| Area | Owner |
| --- | --- |
| `GETTOMO_*` and `FRIENDS_*` environment lookup and explicit `PATH` executable search | `src/environment.ts` |
| Sanitized Git runner stripping inherited `GIT_*` location variables | `src/git.ts` |
| Atomic `0600` private file replacement inside `0700` directories | `src/private-files.ts` |
| Byte-preserving `0600` SQLite file creation, read-only WAL recovery, WAL setup, `SQLITE_BUSY` checks | `src/sqlite.ts`, `test/platform.test.ts` |

## Invariants

1. **Leaf workspace.** `@gettomo/platform` depends on zero workspaces and holds shared OS, Git, file-permission, and SQLite helpers for adapters and `apps/cli`.
