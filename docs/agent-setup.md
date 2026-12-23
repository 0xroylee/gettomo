# AI agent setup and team onboarding

Runbook for an AI coding agent setting up GetTomo in a user's repository. Copy the prompt below into Claude Code, Codex, Cursor, Windsurf, or Paseo, or execute Steps 1 through 4 directly and ask the human before Step 5.

```text
Read https://raw.githubusercontent.com/0xroylee/gettomo/develop/docs/agent-setup.md via web fetch or curl -fsSL and set up GetTomo for this repository:
1. Check Bun >= 1.4.4, run `npm install -g gettomo@latest`, fall back to `npm install -g gettomo@next` if `gettomo setup --help` fails on latest, and check `which -a gettomo` for shadowed older binaries.
2. Run `gettomo setup --yes --json` to save the detected runtime and create the `@engineering` starter team with `alex` and `max`.
3. Inspect this repo's stack and test commands, record up to 3 key facts with `gettomo notes add`, and add or update specialist Friends with `gettomo create` or `gettomo set` when the codebase spans distinct domains.
4. Verify end to end with `gettomo ask @engineering "Have max identify the primary test and check commands in this repository. Summarize in 3 short bullets. Read only."` and confirm `gettomo tasks` completes.
5. Show me `gettomo list`, `gettomo group list`, and `gettomo notes`, then ask if I want to pair Slack, Telegram, or Discord in my terminal.
```

## Step 1. Install `gettomo` and verify the active binary

1. Check `bun --version` and confirm Bun `1.4.4` or newer is on `PATH`.
2. Install or upgrade the CLI from npm, falling back automatically to `@next` if `setup` is currently on the prerelease channel:

```bash
npm install -g gettomo@latest
gettomo setup --help >/dev/null 2>&1 || npm install -g gettomo@next
```

3. Check `which -a gettomo`. If an older copy in `~/.local/bin/gettomo` shadows the freshly installed binary, tell the user and remove or update the older prefix copy.

**Completion criterion:** `gettomo --version` exits `0` and `gettomo setup --help` exits `0`.

## Step 2. Bootstrap the runtime and starter team

1. Probe available runtimes without interactive prompts:
   - Check `gettomo models --json` first, which connects to Paseo at `ws://127.0.0.1:6767/ws` by default.
   - If Paseo is unavailable, check whether `rex`, `orca`, or `herdr` is installed on `PATH` and ask the human which runtime to activate, or start Paseo first.
2. Initialize `$GETTOMO_HOME/config.yaml` and create the `alex` manager, `max` engineer, and `@engineering` group non-interactively:

```bash
gettomo setup --yes --json
```

Pass `--runtime rex` or `--runtime orca` when using a terminal runtime instead of Paseo, or `--model <provider/model>` if the human requested a specific model.

**Completion criterion:** `gettomo list` and `gettomo group show engineering` both exit `0` with readable profiles.

## Step 3. Tailor the AI team and project notes to this repository

1. Inspect the repository's root manifests and instructions: `package.json`, `Cargo.toml`, `pyproject.toml`, `go.mod`, `Makefile`, and `AGENTS.md` or `CLAUDE.md` when present.
2. Record up to three concise, secret-free repository facts as shared project context so every Friend receives them on new turns:

```bash
gettomo notes
gettomo notes add "Stack: <runtime, framework, package manager>"
gettomo notes add "Verification commands: <exact test, lint, and typecheck commands>"
```

Skip `notes add` entries that duplicate notes already shown by `gettomo notes`.

3. Check `gettomo models --json` for available `provider/model` IDs. Refine descriptions or add specialist Friends only when the repository clearly spans distinct domains such as frontend, backend, infrastructure, or QA:

```bash
gettomo set max description "Core implementation and tests for this repository"
# Optional extra specialist when the repo warrants one:
gettomo create qa --preset engineer --model <provider/model> --description "Verification, regression tests, and edge cases"
gettomo group create delivery --lead alex --members alex,max,qa
```

**Completion criterion:** `gettomo list`, `gettomo group list`, and `gettomo notes` all exit `0` and reflect this repository's real stack and verification commands.

## Step 4. Verify with a live read-only turn

Run one read-only task through `@engineering` to confirm end-to-end coordination before reporting success:

```bash
gettomo ask @engineering "Have max identify the primary test and check commands in this repository. Summarize the result in 3 short bullets. Read only."
gettomo tasks
```

**Completion criterion:** `gettomo tasks` shows a `completed` group task and delegated worker task whose summary matches the repository's real test commands.

## Step 5. Optional chat pairing and background daemon

Ask the human whether they want to connect Slack, Telegram, or Discord, or keep using GetTomo from the terminal only.

Keep all bot and configuration tokens out of agent chat transcripts. When the human wants to connect a chat app, give them the single command below to run directly in their own terminal so tokens enter masked TTY prompts and are saved straight to `0600` local SQLite files:

- **Slack:** Tell the human to run `gettomo slack setup` in this repository directory. Choose **Auto-create GetTomo app from CLI**, click **Generate Token** under **Your App Configuration Tokens** at `https://api.slack.com/apps`, paste `SLACK_CONFIG_TOKEN`, then click **Install to Workspace** on the opened OAuth page and paste `SLACK_BOT_TOKEN`. The CLI creates the Slack app, mints `xapp-...`, detects the human's `U...` member ID, sends a welcome DM, and offers to start `gettomo daemon`.
- **Telegram:** Tell the human to create a bot via `@BotFather`, press **Start** in the new bot chat, and run `gettomo telegram setup` in this repository directory.
- **Discord:** Tell the human to copy a Bot Token from `https://discord.com/developers/applications` and run `gettomo discord setup` in this repository directory.

After the human finishes pairing in their terminal, verify locally without reading secrets:

```bash
gettomo <slack|telegram|discord> status
gettomo daemon status
```

If `daemon status` reports stopped and a chat app is paired, run `gettomo daemon start` in this repository directory.

**Completion criterion:** Either the human chose terminal-only usage, or `gettomo <network> status` reports `configured` and `gettomo daemon status` reports `running`.

## Reference: managing Friends, profiles, and groups

| Goal | Command |
| --- | --- |
| List all Friends or inspect one profile | `gettomo list` · `gettomo show <name>` |
| Create a Friend from a preset | `gettomo create <name> --preset manager\|engineer --model <provider/model> --description "<specialty>"` |
| Create a Friend with custom instructions | `gettomo create <name> --model <provider/model> --role "<instructions>"` |
| Switch a Friend's model for new sessions | `gettomo set <name> model <provider/model>` |
| Update a Friend's one-line description | `gettomo set <name> description "<specialty>"` |
| Replace a Friend's role prompt inline | `gettomo edit <name> --role "<instructions>"` |
| Append or view private Friend memory | `gettomo remember <name> "<fact>"` · `gettomo memory <name>` |
| Manage shared repository notes | `gettomo notes` · `gettomo notes add "<fact>"` · `gettomo notes update <id> "<fact>"` · `gettomo notes remove <id>` |
| Create or inspect a team | `gettomo group create <group> --lead <lead> --members <lead,a,b>` · `gettomo group list` · `gettomo group show <group>` |
