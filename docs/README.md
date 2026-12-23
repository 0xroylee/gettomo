# GetTomo docs

[Quick start](quick-start.md) · [AI agent setup](agent-setup.md) · [Install or upgrade](release.md) · [Configuration and local data](configuration.md)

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

Run `gettomo <slack|telegram|discord> setup` (or `gettomo setup`) from the trusted project where requests should run, then start the local coordinator with `gettomo daemon start` if it is not already running. Send `tasks` in an owner DM, then `link #12` with your task number. Reply to the confirmation to continue that session.

## Contribute

[Development](development.md) · [Architecture](architecture.md) · [Testing](testing.md) · [Contributing](../CONTRIBUTING.md) · [Brand kit](../brand/README.md)
