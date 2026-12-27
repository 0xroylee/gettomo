# <img src="brand/logo/icon-128.png" width="36" alt="" />GetTomo

<p align="center">
  <a href="https://www.npmjs.com/package/gettomo">npm</a> · <a href="#quick-start">quick start</a> · <a href="#chat-headquarters">chat</a> · <a href="#typescript-sdk">TypeScript SDK</a> · <a href="#ai-setup">AI setup</a> · <a href="#docs">docs</a> · <a href="#milestones">milestones</a>
</p>

<p align="center">
  English · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/gettomo"><img src="https://img.shields.io/npm/v/gettomo?label=npm&labelColor=333333&color=666666" alt="npm version" /></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/bun-%E2%89%A51.4.4-666666?labelColor=333333" alt="Bun 1.4.4 or newer" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-666666?labelColor=333333" alt="MIT License" /></a>
  <a href="https://github.com/0xroylee/gettomo/stargazers"><img src="https://img.shields.io/github/stars/0xroylee/gettomo?style=flat&labelColor=333333&color=666666&logo=github" alt="GitHub stars" /></a>
  <a href="https://github.com/0xroylee/gettomo/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/0xroylee/gettomo/ci.yml?branch=develop&label=CI&labelColor=333333&color=666666" alt="CI on develop" /></a>
</p>

**Give your local coding agents one goal and get one report back.**

GetTomo coordinates AI coding agents on your computer. Before a release, one agent can trace a login bug while another checks test coverage. The team leader combines their findings so you don’t have to copy answers between sessions.

Start in your terminal. Slack, Discord, and Telegram are optional. [Watch the 44-second demo](https://raw.githubusercontent.com/0xroylee/gettomo/v0.5.0/brand/demo/GetTomo.mp4) · [How the team works](docs/concepts.md)

## <a name="install"></a><a name="terminal"></a><a name="or-set-up-from-your-terminal"></a>Quick start

- [Node.js](https://nodejs.org/) includes `npx`, which runs GetTomo without a global install. [Bun](https://bun.sh) 1.4.4 or newer runs the CLI.
- Start **one runtime** to host your coding sessions. Use [Paseo](https://paseo.sh) with a signed-in provider or [Orca, Herdr or Rex](docs/terminal-runtimes.md#choose-a-host) with a signed-in coding assistant such as Codex or Claude Code.

Check your tools in the terminal.

```bash
npx --version
bun --version
```

### 1. Set up your team

Run setup in a trusted project with a `test` entry under `scripts` in `package.json`.

```bash
npx gettomo@latest setup
```

Choose your runtime, provider and model when prompted. Setup saves your choices locally. Look for the starter team **`@engineering`**, led by **Alex** with **Max** as engineer. If you already have a team, use its names below.

### 2. Ask a question you can check

Your provider receives prompts and context, and each step can use model quota. “Read only” is a request. Your [runtime permissions](docs/configuration.md#what-is-not-protected) control access to files and tools.

```bash
npx gettomo@latest ask @engineering "Have max read scripts.test in package.json. Summarize it. Read only."
```

### 3. Check the result

Look for Max’s task and Alex’s report. If your project has `"test": "bun test"`, the plain text output might look like this.

```console
Task #1 → alex (@engineering leader): completed
  Task #2 → max: completed

Final report from alex (#3, completed)
    The test command is bun test.
```

Compare the answer with `scripts.test` in your own `package.json`. List the tasks to see who did what. Task numbers vary, and earlier releases [use different labels](docs/concepts.md#why-does-the-cli-say-group).

```bash
npx gettomo@latest tasks
```

### Troubleshooting

| What happened? | What to try |
| --- | --- |
| `npx` or `bun` is missing | Install the missing tool above, reopen your terminal and repeat the version checks. |
| Missing or incorrect runtime | Start the runtime. Run `npx gettomo@latest setup --runtime orca`, replacing `orca` with your runtime’s name. See `npx gettomo@latest --help` for supported names. |
| “No ready models” | Setup can save settings without creating the team. Check your sign-in, run `npx gettomo@latest models`, then rerun setup when a model is available. |
| No `@engineering` | Run `npx gettomo@latest group list` for teams and `npx gettomo@latest list` for teammates. Use the names you see or rerun setup to create a team. |
| Paused or waiting for a report | Review any permission request in your runtime. Run `npx gettomo@latest resume 1`, replacing `1` with the leader’s task number from `tasks`. |

[CLI quick start](docs/quick-start.md) · [Set up with an AI agent](#ai-setup) · <a name="install-a-local-release" href="docs/release.md">Local builds</a> · [Upgrading](docs/release.md#upgrade-and-roll-back)

### CLI or SDK?

| I want to… | Use | Example |
| --- | --- | --- |
| Work directly with my team | [CLI](#terminal) or [built-in chat bridge](#chat-headquarters) | Ask for a release review from the terminal or Slack |
| Build my own workflow | [TypeScript SDK](#typescript-sdk) | Automate the same review in a release script |

The SDK calls the local CLI and can reuse your saved teams and teammates.

## Chat headquarters

[![GetTomo: your coding teammates in one thread. Watch the 44-second demo.](brand/applications/gettomo-readme.png)](https://raw.githubusercontent.com/0xroylee/gettomo/v0.5.0/brand/demo/GetTomo.mp4)

[44-second demo · 100+ sessions. One Headquarters.](brand/demo/README.md) · [Slack](docs/slack.md) · [Discord](docs/bots.md#discord) · [Telegram](docs/bots.md#telegram)

<a name="slack"></a><a name="telegram-and-discord"></a>Run `npx gettomo@latest slack setup`, `npx gettomo@latest discord setup`, or `npx gettomo@latest telegram setup` and follow the pairing prompts. Start the [local chat bridge](docs/coordinator.md) with `npx gettomo@latest bridge start` in your project.

**Choose who sees answers.** CLI and setup wizard bindings default to status only. In Slack and Discord, sending `@GetTomo bind` in chat shares answers with everyone in that channel. Use `@GetTomo bind status` for progress only. Telegram groups always show status only.

<a name="coordinate-a-group"></a><a name="find-and-continue-a-session"></a>DM `@engineering: What could block this release?` or ask Max directly with `max: Which tests are missing?` Use [`/tomo inbox`](docs/sessions.md#what-needs-you) to find blockers and ready replies. [Continue a terminal session in chat](docs/sessions.md)

<a name="keep-watch-after-closing-the-terminal"></a><a name="queue-a-group-run"></a><a name="queue-work-explicitly"></a>The bridge also advances [queued team runs](docs/groups.md#queue-a-group-run). Run `npx gettomo@latest bridge start` from a different project to switch the active chat project. `npx gettomo@latest daemon` remains an alias.

## TypeScript SDK

Install the SDK and CLI in the same project to run a release review with your saved team. Keep Bun 1.4.4+ on your `PATH` even if your app runs on Node.js 20+.

```sh
bun add @gettomo/sdk@0.3.0 gettomo@0.5.0
```

Save this as `review.mjs` and run `bun review.mjs` or `node review.mjs`.

```ts
import GetTomo from "@gettomo/sdk";

const tomo = new GetTomo();
const team = await tomo.teams.retrieve("engineering");
const run = await team.run("Have max review this project and summarize release risks. Read only.");
console.log(run.result ?? run.error ?? `Run ${run.id} is ${run.status}`);
```

The script prints the final report or an error. If the review is still in progress, it prints the run ID and status.

[Create a team in TypeScript](docs/sdk.md#run-a-review) · [Resume a run](docs/sdk.md#resume-a-team-run) · [Migrate from SDK 0.2](docs/sdk.md#migrate-from-sdk-02)

## <a name="copy-one-prompt-to-your-ai-agent"></a>AI setup

For guided setup, paste this prompt into Claude Code, Codex, Cursor, Windsurf, or Paseo inside your project.

```text
Read https://raw.githubusercontent.com/0xroylee/gettomo/v0.5.0/docs/agent-setup.md and follow it to set up GetTomo for this project. Use npx gettomo@latest for every CLI command and skip the global install.
```

## How it works and data boundaries

![From Headquarters in Slack, Telegram, or Discord, Alex leads @engineering and assigns Max and Luna separate local sessions. Alex sends one summary back to chat.](brand/applications/gettomo-diagram.png)

The diagram shows an expanded team. Alex asks Max to trace a login redirect and Luna to review the screen, then combines their findings. The starter `@engineering` team has only Alex and Max. The [team guide](docs/groups.md) shows how to create a separate `@delivery` team with Luna and QA.

<a name="share-project-notes"></a><a name="how-it-works"></a><a name="other-execution-hosts"></a>**Where work runs.** [Paseo](https://paseo.sh) is the default runtime and uses its own permission settings. [Orca, Herdr and Rex](docs/terminal-runtimes.md) start read-only sessions by default. Use the CLI’s `--edit` option for an isolated Git worktree. GetTomo adds no filesystem sandbox.

**What gets shared.** GetTomo stores roles and memory locally and includes relevant content in prompts. Teammates can share [project notes](docs/configuration.md#share-project-notes) and task results. Your provider receives prompts and context. Connected chat services see messages sent through them, and `npx gettomo@latest deliver` connects to GitHub. GetTomo runs no hosted relay.

**Protect your GetTomo home.** Local SQLite files can contain plaintext bot tokens and replies. GetTomo creates private state files with POSIX mode `0600`. [Permissions and privacy](docs/configuration.md#what-is-not-protected)

## Docs

[TypeScript SDK guide](docs/sdk.md) · [SDK quickstart and methods](packages/sdk/README.md) · [Migrate from SDK 0.2](docs/sdk.md#migrate-from-sdk-02)

[All guides](docs/README.md) · [Glossary](GLOSSARY.md) · [Quick start](docs/quick-start.md) · [AI agent setup](docs/agent-setup.md) · <a name="find-the-right-friend" href="docs/sessions.md#find-the-right-friend">Suggestions</a> · [Session reuse](docs/sessions.md) · [Teams](docs/groups.md) · [Local chat bridge](docs/coordinator.md) · [Runtime scheduling](docs/coordinator.md#queue-work-explicitly) · [MCP tools](docs/mcp.md) · [Configuration](docs/configuration.md) · <a name="what-is-not-protected" href="docs/configuration.md#what-is-not-protected">Permissions and privacy</a> · [Slack](docs/slack.md) · [Telegram](docs/bots.md#telegram) · [Discord](docs/bots.md#discord) · [GitHub delivery](docs/terminal-runtimes.md#deliver-edits-as-a-pull-request) · [Changelog](CHANGELOG.md)

## Milestones

Track progress on [GitHub milestones](https://github.com/0xroylee/gettomo/milestones) and read full release notes in [CHANGELOG.md](CHANGELOG.md).

- [x] [**v0.5.0**](https://github.com/0xroylee/gettomo/releases/tag/v0.5.0) — [SDK 0.3.0](docs/sdk.md) shares saved teams with the CLI. Use `team.run(goal)` to delegate a goal, then inspect, resume or cancel the run. [Breaking SDK changes and migration](docs/sdk.md#migrate-from-sdk-02)
- [x] [**v0.4.0**](https://github.com/0xroylee/gettomo/releases/tag/v0.4.0) — [SDK 0.2 Spaces and workflows](https://github.com/0xroylee/gettomo/blob/v0.4.0/docs/sdk.md), [MCP tools](docs/mcp.md) and Slack briefings.
- [x] [**v0.3.0**](https://github.com/0xroylee/gettomo/releases/tag/v0.3.0) — Local runtimes, worktree edits, team queues and chat bridges.
- [ ] [**v0.6.0**](https://github.com/0xroylee/gettomo/milestone/4). Reusable team skills, on-demand teammate skills, and `gettomo bench` for comparing models and proposing profile improvements. [#52](https://github.com/0xroylee/gettomo/issues/52) · [#53](https://github.com/0xroylee/gettomo/issues/53)
- [ ] [**v1.0.0**](https://github.com/0xroylee/gettomo/milestone/5). Stable SDK, headless entry points, and runtime contracts, plus versioned SQLite migrations. [#54](https://github.com/0xroylee/gettomo/issues/54)
- [ ] **Future work.** Token-budgeted context assembly, automatic session summarization, `MEMORY.md` compaction, and compact cross-runtime handoff packets. [#51](https://github.com/0xroylee/gettomo/issues/51)

## Thanks

Thanks to the [contributors](https://github.com/0xroylee/gettomo/graphs/contributors) and everyone testing GetTomo in their own projects. [Report an issue →](https://github.com/0xroylee/gettomo/issues/new/choose)

## Agent instructions

Read [AGENTS.md](AGENTS.md) before editing and [CONTRIBUTING.md](CONTRIBUTING.md) before opening an issue or pull request.

## Development

```bash
git clone https://github.com/0xroylee/gettomo.git
cd gettomo
bun install --frozen-lockfile
bun run build

bun run test           # unit tests
bun run check          # fast local checks
bun run check:release  # full subprocess e2e suite
```

[Development](docs/development.md) · [Architecture](docs/architecture.md) · [Testing](docs/testing.md) · [Brand kit](brand/README.md)

## License

[MIT](LICENSE). Bundled webfonts in [brand/fonts](brand/fonts/) retain their SIL Open Font License 1.1 notices.
