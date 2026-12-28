# @gettomo/storage agent guide

## Module owners

| Area | Owner |
| --- | --- |
| Friend files `friend.yaml`, `ROLE.md`, `MEMORY.md`, group files, `commands.yaml`, `config.yaml` | `src/file-registry.ts`, `src/home-config.ts`, `src/yaml-guard.ts` |
| SQLite task, receipt, session link, session watch, and coordinator decision ledger `friends.db` | `src/sqlite-ledger.ts` |
| Queued `@team` run store `runs.db` | `src/run-queue.ts` |
| Git project identity and SHA-256 integrity-checked owner notes `projects.db` | `src/project-notes.ts` |
| Unit suites | `test/storage.test.ts`, `test/project-notes.test.ts` |

## Invariants

1. **Forensic preservation on damaged state.** Verify `0600` permissions via `lstatSync`, `STRICT` SQLite tables, `user_version`, duplicate-free YAML keys via `src/yaml-guard.ts`, and per-row SHA-256 digests before mutating; fail unreadable files or rows with `blocked` without rewriting bytes or echoing corrupted content.
2. **Atomic immediate writes.** Execute ledger claims, schema migrations, and multi-row updates inside `BEGIN IMMEDIATE` transactions, and create private files and SQLite databases through `@gettomo/platform`.
