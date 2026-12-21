# uragentfriends

`friends` is a command-line tool for one person to coordinate local coding agents, called friends, through a [Paseo](https://paseo.sh) daemon. Each friend has a role, a model and its own memory, all stored as files you can edit. A group puts one friend in charge: the lead receives a request and assigns parts of it to the other members. Tasks, decisions, session links and delivery receipts live in one SQLite file. There is no database server and no background service.

## Quick start

You need [Bun](https://bun.sh) 1.4.4 or newer and a running Paseo daemon (default `ws://127.0.0.1:6767/ws`).

```sh
bun install --frozen-lockfile
bun run build
alias friends="$PWD/apps/cli/dist/friends.js"

friends init
friends models
friends create alex --preset manager --model claude/claude-opus-5-5
friends create max --preset engineer --model codex/gpt-6.2-sol
friends group create engineering --lead alex --members alex,max
friends ask @engineering "Investigate the login issue"
friends tasks
friends sessions
friends resume 1
```

`friends --help` lists every command, and `friends <command> --help` explains one. Each command accepts `--json` for scripts.

## How it works

- **Friends** live in `~/.agent-friends/friends/<name>/`: `friend.yaml` (preset, model, description), `ROLE.md` and `MEMORY.md`. Use `friends edit`, `friends set` and `friends remember`, or edit the files directly. A model change applies to new sessions only.
- **Models** are checked against the providers Paseo reports at the time (`friends models`).
- **Asking** starts a task in a new Paseo session. For a direct ask the opening prompt holds the friend's role and its own `MEMORY.md`; the CLI never puts one friend's memory file into another friend's prompt. A group lead's prompt leaves out the lead's memory, because the lead's reply becomes instructions for other members.
- **Groups** (`groups/<name>.yaml`) send the request to the lead with the list of members. Assignments in the lead's reply become subtasks for valid members only. The CLI rejects and records an assignment to the lead itself, to a non-member, to a group or to the same member twice. Workers cannot delegate further.
- **Resuming** works after the CLI restarts: `friends resume <task>` waits for a reply, and `friends resume <task> "<prompt>"` follows up in the same session. Follow-ups never interrupt a running turn and refuse a busy session.
- **Existing sessions**: `friends link <friend> --agent <id>` starts tracking a session started elsewhere, without sending anything.
- **Delivery receipts** make retries safe. `--request-id` is unique per target. Repeating it returns the delivered task, or exits 5 when an earlier attempt may have delivered it, so nothing runs twice. Each session records the Paseo host that owns it, and the CLI refuses to continue it through a different host.
- **Unreadable data** is never rewritten. A damaged friend or group file, task, receipt, decision or session row, or database is flagged, and the work that depends on it is blocked (exit 4) until the data is repaired. Before continuing any task, the CLI checks every task, receipt, session link and decision in that task's conversation, including its parent links; other conversations stay usable.

New data directories are created with mode 0700 and friend, group and database files with 0600; an existing directory you point to keeps its permissions. Set `FRIENDS_HOME` or `--home` to use another data directory, and `FRIENDS_PASEO_URL` or `--paseo-url` for another daemon.

## What is not protected

- Memory isolation covers what the CLI sends. Model output is not confidential: a friend may repeat anything it was told, and replies are stored in `friends.db` and printed.
- Friends run as Paseo agents in your working directory with whatever file and tool access their provider and mode allow. The CLI adds no filesystem sandbox, and file modes protect the data directory only from other local users.
- `FRIENDS_RUNTIME=scripted` selects a local scripted runtime that never contacts an agent. It exists for tests and is used only when selected explicitly; the default runtime is Paseo.

## Development

```sh
bun run dev --help      # run the CLI from source
bun run check           # every check CI runs
```

| Workspace           | Package                    | Role                                                                                       |
| ------------------- | -------------------------- | ------------------------------------------------------------------------------------------ |
| `apps/cli`          | `@uragentfriends/cli`      | The `friends` executable. Parses commands and wires adapters into core.                    |
| `packages/core`     | `@uragentfriends/core`     | Domain model, ports and orchestration built on Effect 4. Runtime-neutral.                  |
| `packages/runtimes` | `@uragentfriends/runtimes` | `AgentRuntime` adapters: Paseo (public `@getpaseo/client` SDK) and a local scripted runtime for tests. |
| `packages/storage`  | `@uragentfriends/storage`  | `FriendRegistry` (editable files) and `Ledger` (`bun:sqlite`) adapters.                    |
| `packages/channels` | `@uragentfriends/channels` | Chat channel adapters. None ship yet.                                                      |

| Doc                                          | Covers                                             |
| -------------------------------------------- | -------------------------------------------------- |
| [docs/architecture.md](docs/architecture.md) | Layers, ports, delivery and how rules are enforced |
| [docs/development.md](docs/development.md)   | Setup, commands and adding a workspace             |
| [docs/testing.md](docs/testing.md)           | Test suites, e2e, live smoke and CI                |
| [CONTRIBUTING.md](CONTRIBUTING.md)           | Branches, pull requests and review                 |
