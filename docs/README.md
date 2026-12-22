# GetTomo docs

[Quick start](quick-start.md) · [Install or upgrade](release.md) · [Configuration and local data](configuration.md)

## Work with agents

| I want to… | Start here |
| --- | --- |
| Find a previous conversation and continue it | [Sessions](sessions.md) · [Suggestions](sessions.md#find-the-right-friend) |
| Let a lead assign tasks and summarize the results | [Groups](groups.md) · [Queue, cancel and retry](groups.md#queue-a-group-run) |
| Share context across agents in a repository | [Project notes](configuration.md#share-project-notes) |
| Watch for blockers or schedule work | [Coordinator](coordinator.md) · [Scheduled prompts](coordinator.md#queue-work-explicitly) |
| Run Codex in a terminal manager | [Orca, Herdr and Rex](terminal-runtimes.md) |
| Review edits and open a pull request | [Isolated worktrees](terminal-runtimes.md#worktrees) · [GitHub delivery](terminal-runtimes.md#deliver-edits-as-a-pull-request) |

Use `gettomo --help` to list commands, `gettomo <command> --help` for options and `gettomo tasks --json` for scripts.

## Connect a chat app

[Slack](slack.md) · [Telegram](bots.md#telegram) · [Discord](bots.md#discord)

One local coordinator runs your connected bots. Start it from the trusted project where requests should run. Send `tasks` in an owner DM, then `link #12` with your task number. Reply to the confirmation to continue that session.

## Native Paseo panel

The plugin needs Paseo 0.21.5 or newer. Install the CLI at `~/.local/bin/gettomo` on the daemon host, or set `GETTOMO_BIN` to the absolute path printed by `command -v gettomo` in the host environment. Enable plugins in Paseo. Install only trusted code. Plugins run unsandboxed and connected clients can start tasks.

Run these commands from a [GetTomo source checkout](../README.md#development).

```sh
paseo plugin install "$PWD/apps/paseo"
paseo plugin ls agent-friends
```

Open a workspace, then choose **Open GetTomo** in the Command Center. Select a Friend or group, enter a prompt and start the task. Use **Refresh** to update session status. **Open** takes you to the agent. **Collect reply** records the result and may dispatch group assignments. See the [plugin overview](../apps/paseo/OVERVIEW.md) for requirements and permissions.

## Contribute

[Development](development.md) · [Architecture](architecture.md) · [Testing](testing.md) · [Contributing](../CONTRIBUTING.md) · [Brand kit](../brand/README.md)
