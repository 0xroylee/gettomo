# How Claude helps people review work

**Recommendation for Team Manager** — Open the morning DM with what changed and the first decision the reader can make. Put the evidence and less urgent work within reach by reply.

## What Anthropic documents

| Surface | What the reader sees |
| --- | --- |
| Claude Code | [Desktop](https://code.claude.com/docs/en/desktop) lets users group and sort sessions and choose where to start a suggested task. The [web sidebar](https://code.claude.com/docs/en/claude-code-on-the-web) lets them archive sessions. The clearest triage example is the [terminal agent view](https://code.claude.com/docs/en/agent-view), a research preview. It groups sessions by whether they need input, are running or have finished. Each row shows the latest question or status, the session name and a time. |
| Slack | Anthropic [retired Claude Code in Slack](https://code.claude.com/docs/en/slack). In the [Claude Tag channel walkthrough](https://claude.com/docs/claude-tag/concepts/how-it-works), Claude edits one checklist as it works. The result gives closed and open counts, then identifies the oldest outstanding contract, who owes a response and since when. Readers steer by replying in the thread. The channel’s Stop button is absent in a one-to-one DM. |
| Morning catch-up | [Claude Tag’s examples](https://claude.com/docs/claude-tag/users/use-cases/catch-up) ask what a thread settled and what remains open, or schedule a weekday channel recap of pending replies. A [Cowork briefing example](https://academy.claude.com/use-cases/build-a-daily-briefing-across-your-tools) connects a Slack mention to a related task and deadline. The user supplies the priorities in the prompt. |

These sources describe separate interfaces and example prompts. They leave the layout of a private morning DM open.

## A DM to test

Illustrative data using [Team Manager’s existing reply commands](../../plugins/team-manager/README.md#review-and-start-work).

> **Overnight** · 4 finished · 1 decision · 2 ready to start
>
> **1. Should we keep the old login flow for one more week?** Max fixed the redirect loop. One client still depends on the old flow.
>
> **Ready** · 2. Add a redirect test · 3. Update the login guide
>
> Reply `Discuss 1 What breaks if we switch today?` or `Start 2`.

Keep partial coverage visible when a source is offline. Show an unresolved decision once, even if several sessions mention it. If nothing needs a decision, lead with the most useful outcome. Check whether someone can identify the risk and start only the intended task from the first message.
