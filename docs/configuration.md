# Configuration and local data

## Saved runtime defaults

`gettomo setup` writes `$GETTOMO_HOME/config.yaml` with the selected runtime and its optional `paseoUrl`, `herdrSession`, or `avatarStyle`. CLI flags take precedence over `GETTOMO_*` variables, followed by legacy `FRIENDS_*` variables, the YAML values, and built-in defaults. Paseo URLs must use WebSockets and omit credentials, query strings, and fragments. A damaged config blocks commands with exit status 4. Repair the file before rerunning setup.

New installations use `~/.gettomo`. GetTomo reuses an existing `~/.agent-friends` directory, including Slack pairing and session links. To override the location, use `--home`, `GETTOMO_HOME` or `FRIENDS_HOME`, in that order. See [upgrade and rollback](release.md#upgrade-and-roll-back).

The default runtime is Paseo at `ws://127.0.0.1:6767/ws`. Use `--paseo-url` or `GETTOMO_PASEO_URL` to select a different daemon. Use `--runtime` or `GETTOMO_RUNTIME` to [choose another host](terminal-runtimes.md#choose-a-host). The corresponding `GETTOMO_*` settings take precedence over legacy `FRIENDS_*` variables.

## How it works

- **Friends** live in `friends/<name>/`: `friend.yaml` (preset, model, description and optional avatar), `ROLE.md` and `MEMORY.md`. Use `gettomo edit`, `gettomo set` and `gettomo remember`, or edit the files directly. A model change applies to new sessions only. Use `gettomo set <name> avatar` (or `gettomo create --avatar`) with an HTTPS image URL, a Slack `:emoji:` shortcode, `winkfold[:<doodles|blocks|profiles|bloom|stamps|pixels|blots|bauhaus|pack/character>]` for a collision-free Winkfold avatar, or `off` to clear the override. Set a team-wide default style in `config.yaml` with `gettomo setup --avatar-style <builtin|winkfold[:<pack>]>`.
- **Models** depend on the active runtime. By default, `gettomo models` lists the providers Paseo reports. See [terminal model selection](terminal-runtimes.md#models-and-permissions) for Orca, Herdr and Rex.
- **Asking** starts a new session on the selected runtime unless you request [session reuse](sessions.md#from-a-terminal). For a direct ask the opening prompt holds the friend's role and its own `MEMORY.md`; the CLI never puts one friend's memory file into another friend's prompt. A group lead's prompt leaves out the lead's memory, because the lead's reply becomes instructions for other members.
- **Groups** (`groups/<name>.yaml`) send the request to the lead with the list of members. Assignments in the lead's reply become subtasks for valid members only. The CLI rejects and records an assignment to the lead itself, to a non-member, to a group or to the same member twice. Workers cannot delegate further.
- **Resuming** works after the CLI restarts: `gettomo resume <task>` waits for a reply, and `gettomo resume <task> "<prompt>"` follows up in the same session. Follow-ups never interrupt a running turn and refuse a busy session.
- **Existing sessions**: `gettomo link <friend> --agent <id>` starts tracking a session started elsewhere, without sending anything.
- **Delivery receipts** make retries safe. `--request-id` is unique per target. Repeating it returns the delivered task, or exits 5 when an earlier attempt may have delivered it, so nothing runs twice. Each session records the runtime host that owns it, and the CLI refuses to continue it through a different host.
- **Unreadable data** is never rewritten. A damaged friend or group file, task, receipt, decision or session row, or database is flagged, and the work that depends on it is blocked (exit 4) until the data is repaired. Before continuing any task, the CLI checks every task, receipt, session link and decision in that task's conversation, including its parent links; other conversations stay usable.

New data directories are created with mode 0700 and friend, group and database files with 0600; an existing directory you point to keeps its permissions. Keep the whole directory private, including database backups.

## What is not protected

- Memory isolation covers what the CLI sends. Model output is not confidential: a friend may repeat anything it was told, and replies are stored in `friends.db` and printed.
- On the default Paseo runtime, agents work in your project with the file and tool access their provider and mode allow. For other runtimes, see [terminal permissions](terminal-runtimes.md#models-and-permissions). The CLI adds no filesystem sandbox, and file modes protect the data directory only from other local users.
- `GETTOMO_RUNTIME=scripted` selects a local scripted runtime that never contacts an agent. It exists for tests and is used only when selected explicitly.

## Share project notes

Notes give every Friend the same project context, for example which database the tests use.

```sh
gettomo notes add "Integration tests use the staging database"
gettomo notes
gettomo notes update 1 "Integration tests use temporary SQLite files"
gettomo notes remove 1
```

A project is the credential-free address of the checkout's `origin` remote, such as `github.com/acme/app`, or its local repository path. Clones and worktrees of the same project share notes. Unrelated checkouts and directories outside Git never see them. New sessions in the project receive the notes as context, not instructions. Notes never include a Friend's memory or transcripts. An unreadable note blocks new work in its project. Preserve a backup before restoring the database or removing the damaged note.

If your repository uses a relative local origin, run `gettomo notes` in the main checkout once. This records the checkout location so linked worktrees resolve the same origin. If you move that checkout, repeat the command there.
