# How a GetTomo team works

After [setup](../README.md#quick-start), you can ask Max a question directly.

```bash
npx gettomo@latest ask max "How do I run the tests?"
```

For a question this small, that's usually enough. Try asking the team the same question to see how delegation works.

## Follow one question through the team

```bash
npx gettomo@latest ask @engineering "Ask max to find the test command in package.json. Read only."
```

The `@` tells GetTomo you're asking a team. Alex and Max are both AI coding agents. Each teammate has a name, a role and a model. As team leader, Alex gets the question first and decides who to ask for help.

In the [README example](../README.md#quick-start), you see three task numbers but only two conversations. GetTomo calls each conversation a *session* and gives each piece of work a *task* number.

| Task | What happens |
| --- | --- |
| `#1` | Alex asks Max to check `package.json`. |
| `#2` | Max opens the file in a separate session and finds `bun test`. |
| `#3` | GetTomo sends Max's finding back to Alex, who replies in the original session. |

Run `npx gettomo@latest tasks` to find your task numbers. If Max got task 2, you can read his reply and ask a follow-up in the same session.

```bash
npx gettomo@latest task 2
npx gettomo@latest resume 2 "Which tests does that command run?"
```

If the team paused and you're still waiting for Alex's report, use Alex's first task number without a question, for example `npx gettomo@latest resume 1`. [More about sessions](sessions.md)

## Where the work runs

A *runtime* is the app that starts sessions on your computer. The *model* is the AI that reads your question and writes a reply. Alex and Max can use the same model and still have separate conversations.

GetTomo works with [Paseo](https://paseo.sh), [Alma](alma.md) and [Orca, Herdr and Rex](terminal-runtimes.md#choose-a-host). If you use T3 Code, this version of GetTomo can't connect to it yet.

- Run `npx gettomo@latest --help` and look under `--runtime` for the apps your version supports.
- Run `npx gettomo@latest models` to see which models you can use with the app you picked.

Paseo uses its own [permissions](configuration.md#what-is-not-protected). Orca, Herdr and Rex start read-only sessions by default. Your AI provider receives prompts and context. A team review can cost more than asking Max directly because Alex also uses the model to plan the work and write the report.

## What teammates share

If everyone needs to know which database to use for tests, put that in [project notes](configuration.md#share-project-notes). New sessions for the project receive notes within the [configured context limit](configuration.md#limit-the-context-in-a-new-session).

If only Max needs a reminder, save it in Max's memory. GetTomo sends that memory to Max when he starts a task. It leaves Alex's memory out of team planning because Alex's reply can become instructions for others.

Keep secrets out of both. Max can repeat a detail in his reply, and Alex can include it in the final report.

## When you have more work

A login bug is a better reason to ask the whole team. Max can trace the redirect while Luna checks what the user sees. Alex can then explain why the login screen keeps coming back. The [team guide](groups.md) shows how to add Luna to a project.

![Alex asks Max to trace a redirect and Luna to check the login screen, then sends their findings to chat.](../brand/applications/gettomo-diagram.png)

The diagram shows a team working in chat. GetTomo calls the Slack, Discord or Telegram conversation your *headquarters*. The [chat bridge](coordinator.md) is a program on your computer that passes messages between the chat and your agents.

`ask` starts work right away. To queue a request for later, use `run add`. GetTomo calls a queued request a [team run](groups.md#queue-a-group-run). The bridge can work through the queue for you, or you can advance it yourself with `run step`.

## Why does the CLI say `group`?

GetTomo keeps older names in commands, saved files and JSON so existing scripts keep working. You may also see these labels in earlier CLI releases.

| What it means | Where you'll see it |
| --- | --- |
| Teammate | `friend` in JSON and `friends/` on disk |
| Team | `npx gettomo@latest group list`, `group` in JSON and `groups/` on disk |
| Team leader | `--lead` in `group create` and `lead` in JSON |

[Quick start](quick-start.md) · [Glossary](../GLOSSARY.md) · [All guides](README.md)
