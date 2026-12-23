# Quick start

Ask two coding agents to find the test command in your project. Alex plans the work, Max reads `package.json` and Alex reports the answer. You can try this from a terminal without setting up a chat app.

## Install

You need [Bun](https://bun.sh) 1.4.4 or newer on your `PATH` and npm. If you already run Agent Friends, [stop the coordinator and back up your data](release.md#upgrade-and-roll-back) before upgrading.

```bash
npm install -g gettomo@latest
gettomo --version
```

## Guided setup

Start [Paseo](https://paseo.sh) and sign in to a provider, or [choose a terminal runtime](terminal-runtimes.md#choose-a-host) such as Rex, Orca or Herdr. Then run `gettomo setup` in a trusted project directory with a `package.json`. You can also hand [agent-setup.md](agent-setup.md) to your coding agent to install and tailor your team automatically.

```bash
gettomo setup
```

When Paseo is running locally, `gettomo setup` selects it automatically, asks only for your provider and model, saves your choice to `config.yaml`, and creates the `alex` manager, `max` engineer, and `@engineering` team. Once `gettomo setup` finishes, skip straight to [Ask the group](#ask-the-group). To connect Slack, Discord, or Telegram later, run `gettomo <slack|discord|telegram> setup`.

For unattended scripts, pass `--yes`, and add `--start-daemon` to start background monitoring:

```bash
gettomo setup --yes --runtime paseo
```

## Choose a model

If you prefer manual step-by-step commands instead of `gettomo setup`, run the following in your project directory.

```bash
gettomo init
gettomo models
```

`init` prints your data directory and database path. It’s safe to run again. If your list of models differs, replace `codex/gpt-6.2-sol` below with an available model ID. You can choose a different model for each agent.

## Create a team

A **Friend** is a named agent with its own role, model and memory. Create these profiles once. If they already exist, check them with `gettomo list` and `gettomo group list`.

```bash
gettomo create alex --preset manager --model codex/gpt-6.2-sol
gettomo create max --preset engineer --model codex/gpt-6.2-sol
gettomo group create engineering --lead alex --members alex,max
```

## Ask the group

Planning, investigating and summarizing each use a model turn. They count toward your provider quota or bill. Agents have the access you grant them in their runtime. Check [what the CLI protects](configuration.md#what-is-not-protected) before working in a sensitive checkout.

```bash
gettomo ask @engineering "Have max identify the test command in package.json. Summarize the result. Read only."
gettomo tasks
```

Look for the group task, Max’s delegated task and Alex’s final report. In the GetTomo repository, the answer is `bun run --filter '*' test`. Compare the answer with `scripts.test` in your own project.

## Continue the conversation

Run `gettomo sessions` to see linked sessions. If a turn pauses, handle any permission request in Paseo, then run `gettomo resume 1` using the lead’s actual task ID. To ask Max a follow-up, use the delegated task ID and include a prompt.

```bash
gettomo resume 2 "Which tests does that command run?"
```

For a private conversation, use `gettomo ask max "Which tests cover the CLI?"`. In a connected bot DM, send `link #2` to attach the task without sending a prompt, then reply to the confirmation. Substitute your own task number.

[Connect Slack](slack.md) · [Connect Telegram or Discord](bots.md) · [Queue a group run](groups.md#queue-a-group-run) · [All guides](README.md)
