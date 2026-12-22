# Coordinate a group

A group can run independent assignments at the same time. Ask the lead to name the prerequisites for each dependent step and summarize the results. For example, after the [quick start](quick-start.md), add two workers and create a separate group.

```sh
gettomo create luna --preset engineer --model codex/gpt-6.2-sol
gettomo create qa --preset engineer --model codex/gpt-6.2-sol
gettomo group create delivery --lead alex --members alex,max,luna,qa
gettomo ask @delivery "Have max review the API and luna review the UI independently. Have qa compare both reports after they finish. Summarize the risks. Read only."
```

The lead decides how to divide the work. Each worker gets its own session, instructions and private memory. A dependent receives the results of its named prerequisites. The lead receives all verified results for the final report. Model output may contain sensitive material. Only put people or agents in a group if they can share these results.

Use `gettomo resume <lead-task>` after a timeout, restart or permission pause. Approve requests in Paseo. A failed prerequisite blocks its dependents and the final report. Use `gettomo task <worker-task>` for the original result and `--json` to inspect the plan, assignments and synthesis. A final report uses an additional model turn. Saved plans without dependencies or a synthesis request keep their original behavior.

Group workers share a project directory. For isolated edits, use a [single Friend’s editable terminal session](terminal-runtimes.md#let-a-friend-edit-files).

## Queue a group run

`gettomo run add` records a group request without sending it. A running daemon starts it in the directory where you queued it, or `gettomo run step <run>` advances it once in the foreground.

```sh
gettomo run add @delivery "Review the release notes and the API changes" --limit 2
gettomo run list
```

Use the run ID from the list. For run 1, inspect progress with `gettomo run show 1`. Without a [coordinator](coordinator.md), run `gettomo run step 1` to advance it.

- To stop an unsent assignment, run `gettomo run cancel 1 qa`. Work already sent keeps running.
- If Max’s assignment definitely failed and Luna is available, run `gettomo run retry 1 max --to luna --request-id fix-1`.

## How the queue handles interruptions

- **Concurrency** — `--limit` accepts 1 to 8 assignments and defaults to 4. Sends in progress and unconfirmed deliveries occupy slots, including when Slack, the daemon or `gettomo resume` advances the run.
- **Assignment** — the lead can name a capability instead of a member. The first unused member whose preset or description contains that word gets the work.
- **Dependencies** — a failed prerequisite blocks its dependents. Once all assignments succeed, the lead writes one final report.
- **Recovery** — a queued run stays on its original runtime, host and lead. A daemon on a different runtime or host leaves the run queued. On the original host it opens the project directory saved with the run. Restarting or advancing the run twice does not resend work.
- **Retries** — repeating a retry with the same `--request-id` returns the original attempt, even if it failed. Only definite failures can be retried. Check the original session before acting on an unconfirmed delivery.
