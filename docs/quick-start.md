# Quick start

Ask your [team](concepts.md) how to run the tests in a project you trust. You can check the answer yourself in `package.json`.

## Install

You need npm and [Bun](https://bun.sh) 1.4.4 or newer. Before upgrading, run `gettomo bridge stop` and [back up your data](release.md#upgrade-and-roll-back). After upgrading, run `gettomo bridge start` in the same project directory. For Agent Friends, follow the [legacy upgrade steps](release.md#upgrade-and-roll-back).

The examples below use `gettomo`. You can type `npx gettomo@latest` in its place or install the command once.

```bash
npm install -g gettomo@latest
gettomo --version
```

## Guided setup

Open the app you use for coding sessions. For [Paseo](https://paseo.sh), sign in to your AI provider. For [Alma](alma.md), open the matching local project and enable a chat model. For [Herdr or Rex](terminal-runtimes.md#choose-a-host), make sure Codex or Claude Code works in your terminal.

In the folder that contains `package.json`, run the setup wizard. You can also [ask your coding assistant to set things up](agent-setup.md).

```bash
gettomo setup
```

Choose your app when the wizard asks for a runtime. If Paseo is already running, the wizard can pick it automatically. To choose the app yourself, add its name to the command, for example `gettomo setup --runtime herdr`.

Pick an available model. GetTomo saves your runtime settings in `config.yaml`. If you have no teammates yet, it creates `@engineering` with Alex as leader and Max as engineer.

Once you see your team, skip to [Ask the team](#ask-the-group). If it's missing, try [troubleshooting](../README.md#troubleshooting).

For scripts, `--yes` skips the prompts. Add `--start-daemon` if you also want to start the chat bridge.

```bash
gettomo setup --yes --runtime paseo
```

## Choose a model

If you skipped the wizard, start here.

```bash
gettomo init
gettomo models
```

`init` prints the paths to your data folder and database. It's safe to run again. Pick a model ID from the list and use it in place of `codex/gpt-6.2-sol` below. Alex and Max can use different models.

## Create a team

Run these commands once. If you've already created teammates or teams, check their names with `gettomo list` and `gettomo group list`. [Why does the command say `group`?](concepts.md#why-does-the-cli-say-group)

```bash
gettomo create alex --preset manager --model codex/gpt-6.2-sol
gettomo create max --preset engineer --model codex/gpt-6.2-sol
gettomo group create engineering --lead alex --members alex,max
```

## <a name="ask-the-group"></a>Ask the team

Alex and Max each make model calls, so a team request can cost more than asking one agent. Check [which files they can access](configuration.md#what-is-not-protected) before you start.

```bash
gettomo ask @engineering "Ask max to find the test command in package.json. Read only."
gettomo tasks
```

Compare Alex's answer with the `test` entry under `scripts` in `package.json`. In GetTomo's own repository, it's `bun run --filter '*' test`.

## Continue the conversation

Use the numbers from `gettomo tasks`. If Alex is still waiting for a reply, check your app for permission requests. Then run `gettomo resume 1`, replacing `1` with Alex's first task number.

To ask Max about his findings, use Max's task number and add your question.

```bash
gettomo resume 2 "Which tests does that command run?"
```

Run `gettomo sessions` to see your conversations. To [continue in chat](sessions.md), send `link #2` in a direct message to your connected bot, then reply to the confirmation.

## Recover a direct CLI ask

Choose and save a request key before the first call. Pass it as `--request-id`.

```bash
gettomo ask max "Find the test command in package.json." --no-wait --request-id find-test-command --json
```

Save the numeric `task.id` from the JSON response. Use that ID to inspect the task and collect the reply. Replace `42` with your task ID and leave the prompt off `resume` to avoid starting a follow-up.

```bash
gettomo task 42 --json
gettomo resume 42 --json
```

If you lost the task ID, repeat the exact original CLI command with the same request key, checkout, GetTomo home, runtime and host. If the first call had no request key, check `gettomo tasks` for the original task before submitting again.

Replaying a CLI ask through the SDK with the same key can start a duplicate turn. See [Recover a direct turn](sdk.md#recover-a-direct-turn).

[Glossary](../GLOSSARY.md) · [Connect Slack](slack.md) · [Connect Discord](bots.md) (experimental) · [Queue a team run](groups.md#queue-a-group-run) · [All guides](README.md)
