# gettomo

<p align="center">
  <img src="brand/logo/icon-128.png" alt="GetTomo" width="100" />
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/gettomo">npm</a> · <a href="#install">install</a> · <a href="#ai-setup">ai setup</a> · <a name="quick-start" href="docs/quick-start.md">quick start</a> · <a href="docs/README.md">docs</a> · <a href="#milestones">milestones</a>
</p>

<p align="center">
  English · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/gettomo"><img src="https://img.shields.io/npm/v/gettomo?label=npm&labelColor=333333&color=666666" alt="npm version" /></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/bun-%E2%89%A51.4.4-666666?labelColor=333333" alt="Bun 1.4.4 or newer" /></a>
  <a href="https://github.com/0xroylee/gettomo/stargazers"><img src="https://img.shields.io/github/stars/0xroylee/gettomo?style=flat&labelColor=333333&color=666666&logo=github" alt="GitHub stars" /></a>
  <a href="https://github.com/0xroylee/gettomo/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/0xroylee/gettomo/ci.yml?branch=develop&label=CI&labelColor=333333&color=666666" alt="CI on develop" /></a>
</p>

---

[![GetTomo — your coding agents in one thread. Watch the 44-second demo.](brand/applications/gettomo-readme.png)](https://raw.githubusercontent.com/0xroylee/gettomo/develop/brand/demo/GetTomo.mp4)

[44s launch demo](brand/demo/README.md) · [supported runtimes today](docs/terminal-runtimes.md)

**find the coding session you need and pick up where you left off.**

- <a name="find-and-continue-a-session"></a>**search by topic** — DM the bot `suggest login redirect`. if it finds Max’s task #12, send `resume #12 Which test failed?` to pick up there. [sessions →](docs/sessions.md)
- <a name="slack"></a><a name="telegram-and-discord"></a>**switch between chat and the terminal** — start in the CLI, send `link #12` in [Slack](docs/slack.md), [Telegram or Discord](docs/bots.md), then reply in the thread. linking alone sends no prompt.
- <a name="coordinate-a-group"></a>**ask a team** — give `@engineering` one task. Alex can split it between Max and Luna, wait for their findings and write one report. [groups →](docs/groups.md)
- <a name="queue-a-group-run"></a><a name="queue-work-explicitly"></a>**queue work** — limit how many assignments run at once, cancel unsent work or retry a failed assignment with another teammate. [run controls →](docs/groups.md#queue-a-group-run)
- <a name="keep-watch-after-closing-the-terminal"></a>**catch a stalled task** — close the terminal and let the local coordinator watch for stuck sessions and permission requests. [coordinator →](docs/coordinator.md)
- <a name="share-project-notes"></a><a name="how-it-works"></a>**give each agent a role** — choose a model, edit its memory and share project notes with the team. profiles and task records live on your machine. [local data →](docs/configuration.md)
- <a name="other-execution-hosts"></a>**review edits before publishing** — run a single agent in an isolated Git worktree with Orca, Herdr or Rex. preview the files and approve the delivery before opening a PR. [terminal runtimes →](docs/terminal-runtimes.md)

---

## install

you need [Bun](https://bun.sh) 1.4.4 or newer and npm. <a name="install-a-local-release" href="docs/release.md">local builds</a> · [upgrading from Agent Friends](docs/release.md#upgrade-and-roll-back)

### <a name="ai-setup"></a>copy one prompt to your AI agent

click the copy button on the block below and paste it into Claude Code, Codex, Cursor, Windsurf or Paseo inside your project:

```text
Read https://raw.githubusercontent.com/0xroylee/gettomo/develop/docs/agent-setup.md via web fetch or curl -fsSL and set up GetTomo for this repository:
1. Check Bun >= 1.4.4, run `npm install -g gettomo@latest`, fall back to `npm install -g gettomo@next` if `gettomo setup --help` fails on latest, and check `which -a gettomo` for shadowed older binaries.
2. Run `gettomo setup --yes --json` to save the detected runtime and create the `@engineering` starter team with `alex` and `max`.
3. Inspect this repo's stack and test commands, record up to 3 key facts with `gettomo notes add`, and add or update specialist Friends with `gettomo create` or `gettomo set` when the codebase spans distinct domains.
4. Verify end to end with `gettomo ask @engineering "Have max identify the primary test and check commands in this repository. Summarize in 3 short bullets. Read only."` and confirm `gettomo tasks` completes.
5. Show me `gettomo list`, `gettomo group list`, and `gettomo notes`, then ask if I want to pair Slack, Telegram, or Discord in my terminal.
```

### or run two commands yourself

start [Paseo](https://paseo.sh) or [choose a terminal runtime](docs/terminal-runtimes.md#choose-a-host), then run:

```bash
npm install -g gettomo@latest
gettomo setup
gettomo ask @engineering "Have max identify the test command in package.json. Summarize the result. Read only."
```

`gettomo setup` detects Paseo automatically, asks only for your provider and model, and creates the `alex` and `max` `@engineering` starter team. connect chat anytime with `gettomo slack setup`, `gettomo telegram setup` or `gettomo discord setup`. [quick start →](docs/quick-start.md) · [AI agent setup →](docs/agent-setup.md)

## docs

[all guides](docs/README.md) · [quick start](docs/quick-start.md) · <a name="find-the-right-friend" href="docs/sessions.md#find-the-right-friend">suggestions</a> · [session reuse](docs/sessions.md) · [groups](docs/groups.md) · [scheduling](docs/coordinator.md#queue-work-explicitly) · [configuration](docs/configuration.md) · <a name="what-is-not-protected" href="docs/configuration.md#what-is-not-protected">permissions and privacy</a> · [Slack](docs/slack.md) · [Telegram](docs/bots.md#telegram) · [Discord](docs/bots.md#discord) · [GitHub delivery](docs/terminal-runtimes.md#deliver-edits-as-a-pull-request) · [changelog](CHANGELOG.md)

## milestones

track progress on [GitHub milestones](https://github.com/0xroylee/gettomo/milestones) and see shipped releases in [CHANGELOG.md](CHANGELOG.md).

- [x] [**v0.3.0**](https://github.com/0xroylee/gettomo/milestone/1). [released](https://github.com/0xroylee/gettomo/releases/tag/v0.3.0). headless CLI across Paseo, Orca, Herdr and Rex, isolated worktree edits, verified PR delivery, group queues, Slack/Telegram/Discord bridges and per-Friend Discord identities. [#45](https://github.com/0xroylee/gettomo/issues/45) · [#48](https://github.com/0xroylee/gettomo/issues/48)
- [ ] [**v0.4.0**](https://github.com/0xroylee/gettomo/milestone/2). headless `gettomo mcp` server for personal agents, bounded multi-bot group discussion and proactive thread triage. [#49](https://github.com/0xroylee/gettomo/issues/49) · [#50](https://github.com/0xroylee/gettomo/issues/50)
- [ ] [**v0.5.0**](https://github.com/0xroylee/gettomo/milestone/3). token-budgeted context assembly, automatic session summarization, `MEMORY.md` compaction and compact cross-runtime handoff packets. [#51](https://github.com/0xroylee/gettomo/issues/51)
- [ ] [**v0.6.0**](https://github.com/0xroylee/gettomo/milestone/4). bounded `@group` edit/review/check/fix loop in isolated worktrees, `gettomo bench` multi-model benchmarking and Meta-Optimizer profile and note upgrade proposals. [#52](https://github.com/0xroylee/gettomo/issues/52) · [#53](https://github.com/0xroylee/gettomo/issues/53)
- [ ] [**v1.0.0**](https://github.com/0xroylee/gettomo/milestone/5). public `@gettomo/sdk` TypeScript package, stable headless ingress and runtime controller contracts and versioned SQLite migrations. [#54](https://github.com/0xroylee/gettomo/issues/54)

## thanks

thanks to the [contributors](https://github.com/0xroylee/gettomo/graphs/contributors) and everyone who tests GetTomo in their own projects. [report an issue →](https://github.com/0xroylee/gettomo/issues/new/choose)

## agent instructions

read [AGENTS.md](AGENTS.md) before editing and [CONTRIBUTING.md](CONTRIBUTING.md) before opening an issue or pull request.

## development

```bash
git clone https://github.com/0xroylee/gettomo.git
cd gettomo
bun install --frozen-lockfile
bun run build

bun run test     # unit tests
bun run check    # fast local checks (check:release runs full e2e)
```

[development](docs/development.md) · [architecture](docs/architecture.md) · [testing](docs/testing.md) · [brand kit](brand/README.md)

## license

this repository does not specify a project license.
