# GetTomo docs

[Glossary](../GLOSSARY.md) · [Quick start](quick-start.md) · [Case studies](case-studies.md) · [AI agent setup](agent-setup.md) · [Install or upgrade](release.md) · [Configuration and local data](configuration.md)

## Work with teammates and teams

| I want to... | Start here |
| --- | --- |
| See how a team turns a request into a report | [How a GetTomo team works](concepts.md) · [Glossary](../GLOSSARY.md) |
| Call local agents from my app or Slack bot | [Install the TypeScript SDK and run a review](sdk.md) · [SDK team quickstart](../packages/sdk/README.md) |
| Find a previous conversation and continue it | [Sessions](sessions.md) · [Suggestions](sessions.md#find-the-right-friend) |
| Let a team leader assign tasks, manage sessions, and summarize results | [Teams](groups.md) · [Queue, cancel and retry](groups.md#queue-a-group-run) |
| Share context across teammates in a repository | [Project notes](configuration.md#share-project-notes) |
| Connect a personal agent to a workspace | [MCP tools](mcp.md) (experimental, `GETTOMO_EXPERIMENTAL=mcp`) |
| Control GetTomo from Grok Bot on my phone | [Use GetTomo from Grok Bot](grok-bot.md) |
| Track a deployment or script result | [Monitors](monitors.md) |
| Keep the background chat bridge running | [Background daemon](coordinator.md) |
| Start a read-only teammate chat in Alma | [Alma setup and recovery](alma.md) |
| Run a model CLI in a terminal runtime | [Herdr and Rex](terminal-runtimes.md) |
| Compare teammates and review failed tasks | [Benchmark and optimize](bench.md) |
| Review edits and open a pull request | [Isolated worktrees](terminal-runtimes.md#worktrees) · [GitHub delivery](terminal-runtimes.md#deliver-edits-as-a-pull-request) |

Use `gettomo --help` to list commands, `gettomo <command> --help` for options and `gettomo tasks --json` for scripts.

## Set up headquarters in chat

[Slack](slack.md) · [Discord](bots.md#discord) (experimental, set `GETTOMO_EXPERIMENTAL=discord` for setup and the bridge)

Run `gettomo <slack|discord> setup` or `gettomo setup` from the trusted project where requests should run. Start the local bridge with `gettomo bridge start`. If the bridge started without `GETTOMO_EXPERIMENTAL=discord`, run `gettomo bridge stop` and then `GETTOMO_EXPERIMENTAL=discord gettomo bridge start` in that project to connect Discord. Running `start` again in the same directory keeps the existing process and its environment.

Pairing a chat bridge turns that chat workspace or DM into your headquarters. Send `tasks` in an owner DM, then `link #12` with your task number. Reply to the confirmation to continue that session.

The [Focus-Shield design](focus-shield.md) covers future notification and peer review behavior.

## Contribute

[Development](development.md) · [Architecture](architecture.md) · [Testing](testing.md) · [Contributing](../CONTRIBUTING.md) · [Brand kit](../brand/README.md)
