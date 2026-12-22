# [![GetTomo — Your coding agents in one thread](brand/applications/gettomo-readme.png)](brand/README.md)

**Find the coding session you need and pick up where you left off.** GetTomo links your local agents to [Slack](docs/slack.md), [Telegram](docs/bots.md#telegram) and [Discord](docs/bots.md#discord). Give a task to one agent or ask a lead to split it across a team and report back. GetTomo stores task history, session links and each agent’s memory on your machine.

[Watch the 44-second demo](https://raw.githubusercontent.com/0xroylee/gettomo/develop/brand/demo/GetTomo.mp4) · [Quick start](#quick-start) · [Find a session](#find-and-continue-a-session) · [Brand kit](brand/README.md)

## Quick start

Install [Bun](https://bun.sh) 1.4.4 or newer, start [Paseo](https://paseo.sh) and sign in to Codex on the machine running Paseo. You can also [use a terminal runtime](docs/terminal-runtimes.md) without Paseo.

```sh
npm install -g gettomo
gettomo init
gettomo models
```

In a trusted project with a `package.json`, try one lead and one worker. Substitute a Codex model ID listed by `gettomo models` if yours differs. The plan, worker reply and final report each use a model turn and count toward your provider quota or bill.

```sh
gettomo create alex --preset manager --model codex/gpt-6.2-sol
gettomo create max --preset engineer --model codex/gpt-6.2-sol
gettomo group create engineering --lead alex --members alex,max
gettomo ask @engineering "Have max identify the test command in package.json. Summarize the result. Read only."
```

Look for Max’s completed task and a final report from Alex. Use `gettomo tasks` to see task IDs and `gettomo sessions` to find the linked sessions. If work pauses, resume with the lead’s task ID, for example `gettomo resume 1`.

Run `gettomo --help` to list commands or `gettomo <command> --help` for details. Use `gettomo tasks --json` in scripts.

Upgrading from Agent Friends? [Stop the old coordinator and back up your existing data](docs/release.md#upgrade-and-roll-back). GetTomo reuses `~/.agent-friends` when present, including the Slack pairing. New installations use `~/.gettomo`. The `GETTOMO_*` settings take precedence over the corresponding `FRIENDS_*` settings.

## Coordinate a group

A group can run independent assignments at the same time. Ask the lead to name the prerequisites for each dependent step and summarize the results. For example, after the quick start, add two workers and create a separate group.

```sh
gettomo create luna --preset engineer --model codex/gpt-6.2-sol
gettomo create qa --preset engineer --model codex/gpt-6.2-sol
gettomo group create delivery --lead alex --members alex,max,luna,qa
gettomo ask @delivery "Have max review the API and luna review the UI independently. Have qa compare both reports after they finish. Summarize the risks. Read only."
```

The lead decides how to divide the work. Each worker gets its own session, instructions and private memory. A dependent receives the results of its named prerequisites. The lead receives all verified results for the final report. Model output may contain sensitive material. Only put people or agents in a group if they can share these results.

Use `gettomo resume <lead-task>` after a timeout, restart or permission pause. Approve requests in Paseo. A failed prerequisite blocks its dependents and the final report. Use `gettomo task <worker-task>` for the original result and `--json` to inspect the plan, assignments and synthesis. A final report uses an additional model turn. Saved plans without dependencies or a synthesis request keep their original behavior.

Group workers share the project directory. Give them separate files to edit or order overlapping changes with dependencies. Group sessions never get their own worktrees. Only a single Friend's `--edit` session on a terminal runtime does.

### Queue a group run

`gettomo run add` records a group request without sending it. A running daemon starts it in the directory where you queued it, or `gettomo run step <run>` advances it once in the foreground.

```sh
gettomo run add @delivery "Review the release notes and the API changes" --limit 2
gettomo run show 1
gettomo run cancel 1 qa           # stop an assignment that has not been sent
gettomo run retry 1 max --to luna --request-id fix-1 # replace a definitely failed assignment
```

At most `--limit` assignments are in flight at once (1 to 8, default 4), counting sends in progress and deliveries that are not yet confirmed. The limit also applies when the daemon or Slack advances the run and when `gettomo resume` settles its lead. Every run ends with one final lead report after all assignments succeed. With `--request-id`, repeating a retry returns the same attempt, even after it fails. A lead may assign by capability instead of by name: the first unused member whose preset or description contains the word receives the work. A run is pinned to the runtime, host and lead it was queued with, and any other host leaves it queued. Restarts, repeated steps and two steps at the same time never send anything twice. A failed prerequisite blocks its dependents. Only a definite failure can be retried, so a delivery that might have arrived is never replayed. Group work stays read-only.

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

## Other execution hosts

Run `gettomo models --runtime rex` to see the available provider choices. Use `GETTOMO_RUNTIME=orca`, `herdr` or `rex` for a shell or coordinator. These hosts launch a new terminal per turn and keep the same Codex or Claude Code conversation for follow-ups. Sessions are read-only unless you add `--edit` to `gettomo ask`. Each editable session then works in its own Git worktree and leaves your checkout untouched. See [setup, editing, model selection and recovery](docs/terminal-runtimes.md).

To turn a completed `--edit` task into a GitHub pull request, preview it, then publish with the approval code the preview prints:

```sh
gettomo deliver preview 12 --check "bun run check"
gettomo deliver publish 12 --check "bun run check" --approve <code>
```

The preview lists the exact files, the paths kept out (such as `.env` files, keys and `MEMORY.md` files) and ignored files left in place. Publishing runs the checks on the exact commit, pushes one new `gettomo/` branch and opens one pull request. It never merges. See [deliver edits](docs/terminal-runtimes.md#deliver-edits-as-a-pull-request).

## Find and continue a session

In a connected bot DM, send `suggest login redirect` to find the session that investigated the bug. If GetTomo suggests Max’s task #12, send `resume #12 Which test failed?` as a new DM. GetTomo sends the question to that session. Reply in the thread to continue. Use the task number from your own suggestion.

Run from the same directory where the agent started. `gettomo sessions` still lists local links offline. For a live view, run:

```sh
gettomo sessions --live
gettomo sessions --search "login"
gettomo inbox --all
gettomo inbox --watch --json
```

Live views show the active host's visible sessions, including ones you haven't linked. Use `--all` to include other directories on that host. Search looks at titles, paths, models, Friend names, agent IDs, status and the last five local task prompts. No transcript or memory file is fetched for search. The inbox lists pending permissions, failed work, delivery questions and replies to collect. Answer permissions in Paseo.

`--watch` keeps the command running in the foreground. It polls every five seconds, prints only changed snapshots, and stops on Ctrl+C or a connection error. With `--json` each line is a complete snapshot.

To use a session you found, copy its agent ID into `gettomo link max --agent <id>`, then run `gettomo resume <task>` once to collect its current reply.

For a new request, let GetTomo decide whether to continue related work.

```sh
gettomo ask max "Investigate the login redirect" --reuse --request-id login-1
gettomo ask max "Test the login redirect" --reuse --request-id login-2
gettomo ask @engineering "Review the checkout timeout" --reuse
```

`ask --reuse` looks for a completed local ask in this directory on this host, with the same Friend or group lead and model. At least two topic words must match. A unique, idle match continues that session. A miss starts fresh. A weak match, tie or busy session stops the send. Use plain `ask` to start fresh or `resume <id>` to choose explicitly. Retry with the same request ID and flags to keep the original choice.

Group asks stay with the group lead. Personal sessions, delegated work, Slack threads and scheduled jobs stay separate. To search the group's **workers** instead, preview a route before sending.

```sh
gettomo route @engineering "Check the login redirect"
gettomo route @engineering "Check the login redirect" --send --request-id login-redirect-1
```

The first command previews the matching worker and shows the words that matched. The second evaluates the current matches again and sends only to a uniquely matched, ready session. To pin a particular choice, use `gettomo resume <task> "<prompt>"` instead. Reuse the same request ID when retrying a send.

Routing checks linked sessions in the current directory. Give a Friend name to search that Friend's work, or a group to search its workers. Group lead conversations are excluded to avoid triggering new delegations. Session topics rank first, followed by matching terms in each Friend's description. Weak, tied or visibly busy matches stop the send. A route miss never starts a new agent.

GetTomo checks the receipt's message ID against the latest complete Paseo turn before recording a reply or dispatching assignments. If another client has advanced the session, the timeline is incomplete, or an older in-flight prompt has no matching ID, collection stops with exit 5. Inspect the session in Paseo before retrying. The task stays unsettled and no prompt is resent. Paseo checks and message delivery are separate operations. If another client starts work in that gap, Paseo queues the prompt. Avoid using two clients to drive a session at the same time. A manually attached session has no original GetTomo prompt, so its initial read is a snapshot. You cannot move a group task to another session or repair a task by taking over a session that another task already tracks. Subsequent follow-ups use message IDs.

## Find the right Friend

```sh
gettomo suggest "Investigate the login redirect"
gettomo suggest @engineering "Refactor the parser"
gettomo briefing
```

Suggestions are read-only. GetTomo looks for a unique session with at least two distinct topic matches in the current directory on this host. If a matching session is busy or the evidence is weak or tied, inspect the task or refine your prompt. With no matching session, GetTomo compares descriptions, then looks for role keywords from the manager and engineer presets. Use `--description` when creating a Friend to describe specialties. An optional group limits the search to its workers.

The briefing works offline. It reports open turns from this GetTomo home and completions and failures recorded in the last 24 hours. Parent IDs connect group work and follow-ups. A completed lead turn can still have open workers. Use `--json` for the full list, or [request a daily Slack DM](docs/slack.md#suggestions-and-daily-briefings).

## Keep watch after closing the terminal

After `gettomo init`, run these commands from your project directory.

```sh
gettomo daemon start
gettomo watch @engineering
gettomo daemon status
gettomo daemon events
gettomo daemon blockers
gettomo daemon digest
```

The daemon watches linked Friends across directories on the selected Paseo host. `gettomo watch @engineering` limits notifications to that group's members. Use `gettomo watch --all` to clear the filter. This setting persists and only affects monitoring. Jobs keep their own targets.

Check `events` for status changes and actions such as collecting a reply or answering a permission in Paseo. `digest` reports the current counts and up to seven daily snapshots taken at the first successful scan of each UTC day. Use `gettomo daemon blockers` to see permissions, failed or uncertain idle work, errors, unavailable sessions and stalls from the last successful scan. Check `gettomo daemon status` for scan freshness.

A running session with an unchanged Paseo update timestamp for 15 minutes gets one stall alert. A newer timestamp resets the timer. A long tool call can be quiet, so GetTomo leaves the session running. To change the threshold, start the daemon with `gettomo daemon start --stall-after 30m`. [Slack](docs/slack.md) can deliver alerts and optional owner-only tool decisions.

### Queue work explicitly

Monitoring alone sends no prompts. The following commands authorize real work with your configured providers. They can consume quota and use your agents' tools. Choose an individual task for a follow-up and a Friend for a routine.

```sh
gettomo daemon follow 2 "Review the remaining failures" --after 10m
gettomo daemon schedule max "Summarize open issues" --every 1d
gettomo daemon jobs
gettomo daemon cancel 2
```

Use the job ID printed by the command when cancelling. A follow-up waits for the original session to be ready. A routine opens a new session in the directory where you scheduled it. The first run defaults to one interval from now. Set `--after 0s` to start immediately. Durations are whole seconds, minutes, hours or days. The minimum repeat interval is one minute. After downtime, the daemon runs a missed routine at most once, then returns to its original cadence. Jobs never approve permissions automatically. Use `gettomo tasks` and inspect the original session before rescheduling an uncertain send.

`gettomo daemon stop` stops only the local coordinator. It leaves Paseo, its agents and pending jobs intact. Run `gettomo daemon start` again after a reboot or to pick up a new build. To supervise the process yourself, use `gettomo daemon run` in the foreground. Both modes accept `--interval 15` to set the fallback scan interval in seconds. Only one coordinator can own a GetTomo home at a time.

The local `coordinator.db` stores watch settings, activity and job prompts alongside `friends.db`. Job listings and event messages omit prompt text. Protect the entire GetTomo home as private data.

## Telegram and Discord

[Pair a bot](docs/bots.md) to DM a Friend or group, bind a group channel for status updates, and continue existing work from another service. Both adapters are off until connected. The same GetTomo daemon runs all three channels.

## Native Paseo panel

Build the CLI with `bun run build` and make it available at `~/.local/bin/gettomo` on the daemon host. If necessary, set `GETTOMO_BIN` to its absolute path in the host environment. Enable plugins in Paseo. Install only trusted code. Plugins run unsandboxed and connected clients can start tasks.

```sh
paseo plugin install "$PWD/apps/paseo"
paseo plugin ls agent-friends
```

Open a workspace, then choose **Open GetTomo** in the Command Center. Select a Friend or group, enter a prompt and start the task. Use **Refresh** to update session status. **Open** takes you to the agent. **Collect reply** records the result and may dispatch group assignments. See the [plugin overview](apps/paseo/OVERVIEW.md) for requirements and permissions.

## Slack

[Connect one Slack app](docs/slack.md) to DM a Friend, mention the app in a channel bound to a group and continue the same session in a thread. Only the configured owner can start work. In the app DM, send `tasks`, then `link #12` to [continue existing work](docs/slack.md#continue-existing-work) in a thread. Use `resume #12 Check the fix` to send a follow-up immediately. Send `runs` or `run #3` to [follow queued group runs](docs/slack.md#group-runs), and `cancel run #3` or `retry run #3 max to luna` to control them. Channels show status by default. Keep the local GetTomo daemon running in the project you want agents to work on.

## How it works

- **Friends** live in `~/.gettomo/friends/<name>/`: `friend.yaml` (preset, model, description), `ROLE.md` and `MEMORY.md`. Use `gettomo edit`, `gettomo set` and `gettomo remember`, or edit the files directly. A model change applies to new sessions only.
- **Models** are checked against the providers Paseo reports at the time (`gettomo models`).
- **Asking** starts a task in a new Paseo session. For a direct ask the opening prompt holds the friend's role and its own `MEMORY.md`; the CLI never puts one friend's memory file into another friend's prompt. A group lead's prompt leaves out the lead's memory, because the lead's reply becomes instructions for other members.
- **Groups** (`groups/<name>.yaml`) send the request to the lead with the list of members. Assignments in the lead's reply become subtasks for valid members only. The CLI rejects and records an assignment to the lead itself, to a non-member, to a group or to the same member twice. Workers cannot delegate further.
- **Resuming** works after the CLI restarts: `gettomo resume <task>` waits for a reply, and `gettomo resume <task> "<prompt>"` follows up in the same session. Follow-ups never interrupt a running turn and refuse a busy session.
- **Existing sessions**: `gettomo link <friend> --agent <id>` starts tracking a session started elsewhere, without sending anything.
- **Delivery receipts** make retries safe. `--request-id` is unique per target. Repeating it returns the delivered task, or exits 5 when an earlier attempt may have delivered it, so nothing runs twice. Each session records the Paseo host that owns it, and the CLI refuses to continue it through a different host.
- **Unreadable data** is never rewritten. A damaged friend or group file, task, receipt, decision or session row, or database is flagged, and the work that depends on it is blocked (exit 4) until the data is repaired. Before continuing any task, the CLI checks every task, receipt, session link and decision in that task's conversation, including its parent links; other conversations stay usable.

New data directories are created with mode 0700 and friend, group and database files with 0600; an existing directory you point to keeps its permissions. Set `GETTOMO_HOME` or `--home` to use another data directory, and `GETTOMO_PASEO_URL` or `--paseo-url` for another daemon.

## What is not protected

- Memory isolation covers what the CLI sends. Model output is not confidential: a friend may repeat anything it was told, and replies are stored in `friends.db` and printed.
- Friends run as Paseo agents in your working directory with whatever file and tool access their provider and mode allow. The CLI adds no filesystem sandbox, and file modes protect the data directory only from other local users.
- `GETTOMO_RUNTIME=scripted` selects a local scripted runtime that never contacts an agent. It exists for tests and is used only when selected explicitly; the default runtime is Paseo.

## Install a local release

`bun run package:cli` builds `dist/release/gettomo-<version>.tgz`, a self-contained package with no workspace links or local state. Install it with `npm install -g --prefix ~/.local ./dist/release/gettomo-<version>.tgz`. [Release](docs/release.md) covers verification, upgrade and rollback.

## Development

To use features from this checkout before the next npm release, build the local CLI.

```sh
bun install --frozen-lockfile
bun run build
alias gettomo="$PWD/apps/cli/dist/gettomo.js"
```

```sh
bun run dev --help      # run the CLI from source
bun run check           # every check CI runs
```

| Workspace           | Package                    | Role                                                                                       |
| ------------------- | -------------------------- | ------------------------------------------------------------------------------------------ |
| `apps/cli`          | `@gettomo/cli`      | The `gettomo` executable. Parses commands and wires adapters into core.                    |
| `packages/core`     | `@gettomo/core`     | Domain model, ports and orchestration built on Effect 4. Runtime-neutral.                  |
| `packages/runtimes` | `@gettomo/runtimes` | `AgentRuntime` adapters: Paseo, Orca, Herdr, Rex and the scripted test runtime. Pull request delivery. |
| `packages/storage`  | `@gettomo/storage`  | `FriendRegistry` (editable files), `Ledger`, `RunQueue` and `ProjectNotes` (`bun:sqlite`) adapters. |
| `packages/daemon` | `@gettomo/daemon` | Local monitoring, queue ownership, scheduling and restart recovery. |
| `apps/paseo` | `@gettomo/paseo` | Native workspace panel and daemon RPC. |
| `packages/channels` | `@gettomo/channels` | Slack, Telegram and Discord connections, owner checks, thread routing and notifications.                                                      |

| Doc                                          | Covers                                             |
| -------------------------------------------- | -------------------------------------------------- |
| [docs/architecture.md](docs/architecture.md) | Layers, ports, delivery and how rules are enforced |
| [docs/development.md](docs/development.md)   | Setup, commands and adding a workspace             |
| [docs/testing.md](docs/testing.md)           | Test suites, e2e, live smoke and CI                |
| [CONTRIBUTING.md](CONTRIBUTING.md)           | Branches, pull requests and review                 |
