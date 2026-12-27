# How a GetTomo team works

Suppose you’ve just opened a project and want to know how to run its tests. For a single answer, ask one teammate directly with `npx gettomo@latest ask max "How do I run the tests?"`. If you want someone to divide the work and check the results, ask a **team**. GetTomo sends each assignment to the right agent and keeps track of the replies.

## Follow one question through the team

After [setup](../README.md#quick-start), try this in a project with a test script.

```bash
npx gettomo@latest ask @engineering "Have max read scripts.test in package.json. Summarize it. Read only."
```

1. **GetTomo finds the team.** The `@` in `@engineering` tells GetTomo to send the question to the team’s **leader**, Alex. Each **teammate**, including Alex, is a named coding agent with a role and a model.
2. **Alex decides how to answer.** When Alex assigns the investigation to Max, GetTomo starts a separate **session** for Max. A session is one agent’s conversation in your project.
3. **Max reports back.** Max reads the test script. GetTomo passes the result back to Alex for the summary. If the script says `"test": "bun test"`, you can verify the answer by opening `package.json`.

Each piece of work has a numbered **task**. Alex plans the work (`#1`), Max investigates in a separate session (`#2`), and Alex writes the report in the original session (`#3`).

| To find out… | Run |
| --- | --- |
| Who worked on the question? | `npx gettomo@latest tasks` |
| What did Max find? | `npx gettomo@latest task 2` |
| Which tests does that command run? | `npx gettomo@latest resume 2 "Which tests does that command run?"` |

Replace `2` with Max’s task number. The follow-up continues [Max’s session](sessions.md). To collect a paused team request, use `resume` with the **leader’s** task number and no new question.

## Where the work runs

A **runtime** starts and manages sessions on your computer. A **model** reads the request and produces an answer through your provider. Alex and Max can use the same model while keeping separate conversations. Each step can consume provider quota, from planning to the final report.

Use the runtime where you already work. The CLI supports [Paseo](https://paseo.sh) and [Orca, Herdr and Rex](terminal-runtimes.md#choose-a-host). T3 Code is another example of a runtime. This version of GetTomo has no T3 Code integration.

To see which runtimes your CLI supports, look for `--runtime` in the first command’s output. The second command lists models available through your selected runtime.

```bash
npx gettomo@latest --help
npx gettomo@latest models
```

Your provider receives prompts and relevant context. Paseo uses its own permissions. Orca, Herdr and Rex default to read-only sessions. Check [what GetTomo protects](configuration.md#what-is-not-protected) before sharing a sensitive project.

## What teammates share

- **Memory** belongs to one teammate. GetTomo includes Max’s memory when Max starts a direct or delegated task. It leaves Alex’s private memory out of team planning because Alex’s reply can become instructions for others.
- **[Project notes](configuration.md#share-project-notes)** give every new session in the same Git project shared facts, such as which test database to use.
- **Results** can pass between teammates and appear in the final report. A model may repeat information from its context.

## When you have more work

For a login bug, Alex could ask Max to trace a redirect and Luna to review the screen at the same time. The starter team has Alex and Max. The [team guide](groups.md) shows how to add more teammates.

![Alex assigns separate investigations to Max and Luna and returns one report to chat.](../brand/applications/gettomo-diagram.png)

You can also move the conversation to chat or queue work for later.

- **Headquarters** is your paired Slack, Discord or Telegram conversation. A [chat bridge](coordinator.md) runs locally and carries messages between that conversation and GetTomo.
- A **[team run](groups.md#queue-a-group-run)** queues work for later. Use `run add` to queue a request and let the bridge advance it, or use `run step` yourself. The `ask` example above starts immediately and works without a bridge.

## Why does the CLI say `group`?

GetTomo keeps older names in commands, saved files and JSON so existing scripts keep working. You may also see these labels in earlier CLI releases.

| What it means | Where you’ll see it |
| --- | --- |
| Teammate | `friend` in JSON and `friends/` on disk |
| Team | `npx gettomo@latest group list`, `group` in JSON and `groups/` on disk |
| Team leader | `--lead` in `group create` and `lead` in JSON |

[Quick start](quick-start.md) · [Glossary](../GLOSSARY.md) · [All guides](README.md)
