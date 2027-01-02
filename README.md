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

Ask GetTomo, "Why does signing in take me back to the login page?" The team leader can send one AI coding agent to trace the redirect and another to check the tests. You get one reply, without copying answers between windows.

The agents run on your computer. Ask them in the terminal, Slack or Discord (experimental).

[Watch the 44-second demo](https://raw.githubusercontent.com/0xroylee/gettomo/v0.5.0/brand/demo/GetTomo.mp4) · [How the team works](docs/concepts.md) · [Case studies](docs/case-studies.md)

## <a name="install"></a><a name="terminal"></a><a name="or-set-up-from-your-terminal"></a>Quick start

[Node.js](https://nodejs.org/) comes with `npx`, so you can try GetTomo without installing it globally. You'll also need [Bun](https://bun.sh) 1.4.4 or newer. Check both in your terminal.

```bash
npx --version
bun --version
```

Open the app where you run your coding agents. GetTomo calls this your *runtime*.

- For [Paseo](https://paseo.sh), make sure you're signed in to your AI provider.
- For [Alma](docs/alma.md), start Alma and open the matching local project. Teammate chats are read-only.
- For [Herdr or Rex](docs/terminal-runtimes.md#choose-a-host), check that Codex or Claude Code works in your terminal.

### 1. Set up your team

In a project you trust, open `package.json` and look for `test` under `scripts`. Run setup in that folder.

```bash
npx gettomo@latest setup
```

Pick your usual model when asked. GetTomo saves your settings locally and creates `@engineering` with Alex as team leader and Max as engineer. If you already have a team, use its names below.

### <a name="2-ask-a-question-you-can-check"></a>2. Find the test command

Address the team with `@engineering`. Alex gets your question first and can pass it to Max.

Your AI provider sees your question and any code the agents send. Each reply can count toward your bill or usage limit. Even with "Read only" in the prompt, [your app's permissions](docs/configuration.md#what-is-not-protected) control file access.

```bash
npx gettomo@latest ask @engineering "Ask max to find the test command in package.json. Read only."
```

### 3. Check the result

If you saw `"test": "bun test"` in the file, you might get this reply.

```console
Task #1 → alex (@engineering leader): completed
  Task #2 → max: completed

Final report from alex (#3, completed)
    The test command is bun test.
```

Compare Alex's answer with your `test` script. Run `tasks` to find Max's task number. Yours may differ.

```bash
npx gettomo@latest tasks
```

### Troubleshooting

| What happened? | What to try |
| --- | --- |
| `npx` or `bun` is missing | Install Node.js for `npx` or Bun for `bun`, then reopen your terminal. |
| Setup missed my app | Start your app and run `npx gettomo@latest setup --runtime rex`. Replace `rex` with the name listed under `--runtime` in `npx gettomo@latest --help`. |
| `No ready models` | Setup saved your settings but skipped team creation. Sign in and run `npx gettomo@latest models`. When your model appears, run setup again. |
| No `@engineering` | Check `npx gettomo@latest group list` for teams and `npx gettomo@latest list` for teammates. Use the names you see or run setup again. [Why `group`?](docs/concepts.md#why-does-the-cli-say-group) |
| Still waiting for Alex | Check your app for a permission request. Run `npx gettomo@latest resume 1` with Alex's task number in place of `1`. |

[CLI quick start](docs/quick-start.md) · [Set up with an AI agent](#ai-setup) · <a name="install-a-local-release" href="docs/release.md">Local builds</a> · [Upgrading](docs/release.md#upgrade-and-roll-back)

### CLI or SDK?

| I want to… | Use | Example |
| --- | --- | --- |
| Work directly with my team | [CLI](#terminal) or [built-in chat bridge](#chat-headquarters) | Ask for a release review from the terminal or Slack |
| Build my own workflow | [TypeScript SDK](#typescript-sdk) | Automate the same review in a release script |

The SDK calls the local CLI and can reuse your saved teams and teammates.

## Chat headquarters

[![GetTomo: your coding teammates in one thread. Watch the 44-second demo.](brand/applications/gettomo-readme.png)](https://raw.githubusercontent.com/0xroylee/gettomo/v0.5.0/brand/demo/GetTomo.mp4)

[44-second demo · 100+ sessions. One Headquarters.](brand/demo/README.md) · [Slack](docs/slack.md) · [Discord](docs/bots.md#discord) (experimental)

<a name="slack"></a><a name="discord"></a>For Discord, run `export GETTOMO_EXPERIMENTAL=discord` before pairing and keep it set when starting the bridge. Run `npx gettomo@latest slack setup` or `npx gettomo@latest discord setup` and follow the pairing prompts. Start the [local chat bridge](docs/coordinator.md) with `npx gettomo@latest bridge start` in your project.

**Choose who sees answers.** When you connect a channel from the terminal, everyone in it sees progress updates by default. In Slack and Discord, sending `@GetTomo bind` in chat shares answers with everyone in that channel. Use `@GetTomo bind status` for progress only.

<a name="coordinate-a-group"></a><a name="find-and-continue-a-session"></a>DM `@engineering: What could block this release?` or ask Max directly with `max: Which tests are missing?` Use [`/tomo inbox`](docs/sessions.md#what-needs-you) to see replies and requests for your approval. [Continue a terminal session in chat](docs/sessions.md)

<a name="keep-watch-after-closing-the-terminal"></a><a name="queue-a-group-run"></a><a name="queue-work-explicitly"></a>The bridge also picks up [queued team runs](docs/groups.md#queue-a-group-run). Run `npx gettomo@latest bridge start` from a different project to switch the active chat project. `npx gettomo@latest daemon` remains an alias.

### Context and teammate skills

Use `gettomo task 12 --handoff` to [brief a fresh session](docs/configuration.md#carry-context-to-a-new-session). Review the output before sharing it. Run `gettomo skill install diff-review` to install a built-in procedure offline. [Allow it for one teammate](docs/teammate-skills.md) and select it with `--skill diff-review` on a fresh ask.

### Optional plugins

CLI 0.7.0 blocks older versions of [Team Manager](plugins/team-manager/README.md#build-from-a-checkout) and [Vercel Factory](plugins/vercel-factory/README.md#install-with-gettomo). Use Team Manager 0.2.0 and Factory 0.3.x. Build from source if compatible packages are unavailable on npm.

Use the [Vercel Factory plugin](plugins/vercel-factory/README.md) from the terminal to turn an assigned Board task into a tested, independently reviewed PR on local Paseo. You approve publication locally. The plugin needs no chat bot. Once installed, configure it with `gettomo plugin setup vercel-factory`.

For chat plugins, follow the guide to enable each one for your paired bot. Installation leaves them disabled.

- [Team Manager](plugins/team-manager/README.md) sends a private daily plan at 09:00 Hong Kong time. Use `/tomo today` to review priorities and start selected work.
- [GitHub Review](plugins/github-review/README.md) shows public PRs and individual GitHub Actions steps in Slack after you give consent. Send `/tomo prs owner/repo` in the owner DM.

```sh
npx gettomo@latest plugin install github-review
```

## TypeScript SDK

Install the SDK and CLI in the same project to run a release review with your saved team. Keep Bun 1.4.4+ on your `PATH` even if your app runs on Node.js 20+.

```sh
bun add @gettomo/sdk@0.3.2 gettomo@0.7.0
```

Save this as `review.mjs` and run `bun review.mjs` or `node review.mjs`.

```ts
import GetTomo from "@gettomo/sdk";

const tomo = new GetTomo();
const team = await tomo.teams.retrieve("engineering");
const run = await team.run("Have max review this project and summarize release risks. Read only.");
console.log(run.result ?? [`Run #${run.id} (${run.status})`, run.error].filter(Boolean).join(" · "));
```

The script prints the final report when ready. Otherwise, it shows the run ID, status and any error. If the run needs permission, resolve the request in your runtime, then call `await tomo.runs.resume(id)` with the displayed run ID.

[Create a team in TypeScript](docs/sdk.md#run-a-review) · [Resume a run](docs/sdk.md#resume-a-team-run) · [Migrate from SDK 0.2](docs/sdk.md#migrate-from-sdk-02)

## <a name="copy-one-prompt-to-your-ai-agent"></a>AI setup

For guided setup, paste this prompt into Claude Code, Codex, Cursor, Windsurf, or Paseo inside your project.

```text
Read https://raw.githubusercontent.com/0xroylee/gettomo/v0.7.0/docs/agent-setup.md and follow it to set up GetTomo for this project. Use npx gettomo@latest for every CLI command and skip the global install.
```

## How it works and data boundaries

![From Headquarters in Slack or Discord, Alex leads @engineering and assigns Max and Luna separate local sessions. Alex sends one summary back to chat.](brand/applications/gettomo-diagram.png)

The diagram shows an expanded team. Alex asks Max to trace a login redirect and Luna to review the screen, then combines their findings. The starter `@engineering` team has only Alex and Max. The [team guide](docs/groups.md) shows how to create a separate `@delivery` team with Luna and QA.

<a name="share-project-notes"></a><a name="how-it-works"></a><a name="other-execution-hosts"></a>**Where work runs.** [Paseo](https://paseo.sh) is the default runtime and uses its own permission settings. [Herdr and Rex](docs/terminal-runtimes.md) start read-only sessions by default. Use the CLI’s `--edit` option for an isolated Git worktree. GetTomo adds no filesystem sandbox.

**What gets shared.** GetTomo stores roles and memory locally and includes relevant content in prompts. Teammates can share [project notes](docs/configuration.md#share-project-notes) and task results. Your provider receives prompts and context. Connected chat services see messages sent through them, and `npx gettomo@latest deliver` connects to GitHub. GetTomo runs no hosted relay.

**Keep your GetTomo folder private.** Its databases can contain bot tokens and replies in plain text. On Unix, GetTomo creates these files so only your user account can read and write them (`0600`). [Permissions and privacy](docs/configuration.md#what-is-not-protected)

## Docs

[TypeScript SDK guide](docs/sdk.md) · [SDK quickstart and methods](packages/sdk/README.md) · [Migrate from SDK 0.2](docs/sdk.md#migrate-from-sdk-02)

[All guides](docs/README.md) · [Glossary](GLOSSARY.md) · [Quick start](docs/quick-start.md) · [AI agent setup](docs/agent-setup.md) · <a name="find-the-right-friend" href="docs/sessions.md#find-the-right-friend">Suggestions</a> · [Session reuse](docs/sessions.md) · [Teams](docs/groups.md) · [Local chat bridge](docs/coordinator.md) · [Runtime scheduling](docs/coordinator.md#queue-work-explicitly) · [MCP tools](docs/mcp.md) (experimental) · [Configuration](docs/configuration.md) · <a name="what-is-not-protected" href="docs/configuration.md#what-is-not-protected">Permissions and privacy</a> · [Slack](docs/slack.md) · [Discord](docs/bots.md#discord) (experimental) · [GitHub delivery](docs/terminal-runtimes.md#deliver-edits-as-a-pull-request) · [Changelog](CHANGELOG.md)

## Milestones

Track progress on [GitHub milestones](https://github.com/0xroylee/gettomo/milestones) and read full release notes in [CHANGELOG.md](CHANGELOG.md).

- [x] [**v0.7.0**](https://github.com/0xroylee/gettomo/releases/tag/v0.7.0) — [Monitors](docs/monitors.md) for GitHub runs, PR checks, deployments and owner scripts, with results in Slack or a [webhook](docs/monitors.md#send-results-to-a-webhook). [Memory cleanup](docs/configuration.md#clean-up-teammate-memory) and [topic recovery](docs/sessions.md#recover-an-earlier-topic). Orca and Telegram support ended. MCP and Discord are off by default.
  - Preview memory cleanup with `gettomo memory compact max`. Only a second run with the printed `--approve <code>` changes memory.
  - GetTomo [selects relevant context within each section’s character limit](docs/configuration.md#limit-the-context-in-a-new-session) and rebuilds session summaries from local task history. [#51](https://github.com/0xroylee/gettomo/issues/51)
- [x] [**v0.6.0**](https://github.com/0xroylee/gettomo/releases/tag/v0.6.0) — Bounded team reports, task handoffs and [on-demand teammate skills](docs/teammate-skills.md).
- [x] [**v0.5.0**](https://github.com/0xroylee/gettomo/releases/tag/v0.5.0) — [SDK 0.3.0](docs/sdk.md) shares saved teams with the CLI. Use `team.run(goal)` to delegate a goal, then inspect, resume or cancel the run. [Breaking SDK changes and migration](docs/sdk.md#migrate-from-sdk-02)
- [x] [**v0.4.0**](https://github.com/0xroylee/gettomo/releases/tag/v0.4.0) — [SDK 0.2 Spaces and workflows](https://github.com/0xroylee/gettomo/blob/v0.4.0/docs/sdk.md), [MCP tools](docs/mcp.md) (experimental) and Slack briefings.
- [x] [**v0.3.0**](https://github.com/0xroylee/gettomo/releases/tag/v0.3.0) — Local runtimes, worktree edits, team queues and chat bridges.
- [ ] [**v1.0.0**](https://github.com/0xroylee/gettomo/milestone/5). Stable SDK, headless entry points, and runtime contracts, plus versioned SQLite migrations. [#54](https://github.com/0xroylee/gettomo/issues/54)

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
