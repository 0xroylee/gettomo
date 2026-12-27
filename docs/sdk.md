# Embed GetTomo in a TypeScript app

Use `@gettomo/sdk` to ask a local coding agent a question and return the answer to your app. For example, a Slack bot can ask which tests overlap and post the review back to the original thread. Your app handles authentication, scheduling and delivery. GetTomo records individual operations, and the selected runtime runs the agent.

## Install

The SDK runs on Node.js 20+ or Bun 1.4.4+. It starts the local `gettomo rpc` CLI, which requires Bun 1.4.4+ on `PATH` even when your app uses Node. Start [Paseo](https://paseo.sh) and sign in to a provider, or [configure a terminal runtime](terminal-runtimes.md#choose-a-host). A chat connection is optional.

In a trusted project with a `package.json`, install the SDK and CLI together.

```sh
npm install @gettomo/sdk@0.2.0 gettomo@0.4.0
```

This pair supports [Space reviews](#run-a-review) and the [legacy teammate and team API](#ask-a-teammate). The previous pair, `@gettomo/sdk@0.1.0` and `gettomo@0.3.8`, supports the legacy API. See [install from local archives](#install-from-local-archives) when testing a checkout.

## Check the connection

Save this as `catalog.mjs` in the project root and run `node catalog.mjs`. It lists the active host, ready model IDs and local profiles without sending a prompt.

```js
import { resolve } from "node:path";
import { createTomoClient } from "@gettomo/sdk";

const client = createTomoClient({
  cwd: process.cwd(),
  command: [resolve("node_modules/.bin/gettomo")],
});
try {
  const { host, models, friends, groups } = await client.catalog();
  console.log("Host", host);
  console.table(models);
  console.table(friends);
  console.table(groups);
} finally {
  await client.close();
}
```

Keep the host and model IDs for the Space example. An empty teammate list is normal on a fresh home. If no models are ready, check your runtime and provider sign-in first.

## Run a review

Save this as `review.ts` in the app root. This example uses the runtime selected by the CLI. Set `TOMO_HOST_ID` and `TOMO_MODEL` to the host and a full model ID from the catalog. Use a stable run ID from your app, such as a pull request number plus its head commit.

```ts
import { resolve } from "node:path";
import { bot, preset, space, status } from "@gettomo/sdk";

const { TOMO_HOST_ID: hostId, TOMO_MODEL: model, TOMO_RUN_ID: runId } = process.env;
if (!hostId || !model || !runId) throw new Error("Set the host, model and run IDs.");

const project = await space({
  cwd: process.cwd(),
  command: [resolve("node_modules/.bin/gettomo")],
  hostId,
});
try {
  const reviewer = bot({ name: "test-reviewer", preset: preset.engineer, model });
  const thread = project.thread({ id: runId, bot: reviewer });
  const operation = await thread.ask({
    requestId: "coverage",
    prompt: "Find two tests that may overlap. What coverage would we lose by removing one?",
    wait: false,
  });
  console.log("Operation", operation.id, operation.status);

  const review = await project.resume({ operationId: operation.id, wait: true });
  if (review.status === status.completed) {
    console.log(review.result);
  } else {
    console.log(review.status, review.report.error ?? review.report.task.error);
  }
} finally {
  await project.close();
}
```

```sh
TOMO_HOST_ID='<host>' TOMO_MODEL='<model-id>' TOMO_RUN_ID='pr-42-abc123' bun review.ts
```

Expect a numeric operation ID followed by the review or its current status. The first ask saves the Bot profile locally and requests a read-only turn that uses provider quota. A conflicting saved definition raises a `TomoError`. Use a different name or restore the original definition. Review [runtime permissions](configuration.md#what-is-not-protected) before using a sensitive checkout.

## Map your app to GetTomo

| Your app | SDK | What to keep stable |
| --- | --- | --- |
| Project on a particular host | `space({ cwd, runtime: runtime.paseo, hostId })` | The GetTomo home, absolute checkout path, runtime and host. Select these from trusted app configuration. |
| Reviewer persona | `bot({ name, model, preset: preset.engineer })` | A reusable name and model, with either a preset or a custom `role`. |
| One conversation | `project.thread({ id, bot })` | One Bot per Thread. Use a fresh request ID for each follow-up. |
| Parallel reviews of one change | `project.threadGroup({ id })` | Create a Thread per review with `group.thread({ id, bot })`. Even two Threads using the same Bot keep separate histories. |
| One prompt and its result | `thread.ask({ requestId, prompt })` | Store the exact prompt and request ID before dispatch, then the returned operation ID. |
| Optional external objective | `goal({ objective, externalId })` | Call `track(operation)` on each update. Counts reflect the latest state per operation in one Space, in memory. |

Paseo and Orca on the same checkout use separate Spaces. They can share profile definitions and project notes. Threads, request IDs, operations and briefings stay scoped to each Space. A Thread Group groups conversations. To delegate automatically through a team leader, use the existing client's `@team` target.

For a [complete parallel review](../packages/sdk/README.md#run-a-space-workflow), compose `parallel` for the reviews, `branch` to check that both completed, and `sequence` to pass the results along. Calling the composed function starts the work. Your app saves workflow progress and decides when to run the next step.

## Recover a review or report a blocker

Reopen the same Space after a restart. Keep the group ID, Thread ID and Bot definition alongside your saved request and operation IDs.

| What happened | What your app should do |
| --- | --- |
| No operation ID came back | Recreate the same Thread and repeat the original ask with the same request ID and exact prompt. |
| `status.dispatching`, `status.running` or `status.uncertain` | Collect with `project.resume({ operationId, wait: false })`. Keep the original ID while delivery is uncertain. |
| `status.needsAttention` | Show the blocker to the owner. Let the runtime or verified owner flow handle permission decisions, then collect again. |
| `status.failed` or a rejected call | Inspect `report.error`, `report.task.error` or the thrown `TomoError.code`. Resolve the cause before starting new work. |
| `status.completed` | Save the result. Use `project.history(operationId)` for recorded turns. A follow-up uses `thread.ask` with a new request ID. |

## Connect Slack and set an avatar

- **Use the built-in bridge.** [Pair Slack](slack.md), then run `./node_modules/.bin/gettomo slack briefing 09:00 --space` from the intended checkout. The daemon sends the paired owner a daily [Space briefing](slack.md#suggestions-and-daily-briefings).
- **Use your existing Slack bot.** The [listener example](../examples/slack.ts) maps the verified DM root to a Thread and the message timestamp to a request ID. Your app posts the reply and deduplicates delivery. For a daily report, call `project.briefing()` per Space and combine open work with completed and failed turns from the past 24 hours.

After the first review, set the profile’s reply icon in the same GetTomo home. Slack needs `chat:write.customize` to display the override through the built-in bridge.

```sh
./node_modules/.bin/gettomo set test-reviewer avatar :rocket:
./node_modules/.bin/gettomo show test-reviewer
```

Use an HTTPS image URL or `winkfold:bloom` instead of `:rocket:` for an image. Use `off` to restore the [default avatar](configuration.md). The optional catalog field `friends[].avatar` can contain a profile override or an icon from the configured team style. The SDK's `bot()` has no avatar setter. An app that posts its own messages controls how it displays the profile.

## Ask a teammate

Pick an existing name from `friends` or a team such as `@engineering`. If you have no profiles, run `./node_modules/.bin/gettomo setup` to [create the starter team](quick-start.md). Each new prompt uses provider quota. A team may make several model calls.

Insert this block inside the catalog example's `try`, after the lookup. Use a new request ID for each new message. Reuse the same ID and prompt when retrying the same message.

```js
const turn = await client.ask({
  target: "max",
  requestId: "issue-42-test-command",
  prompt: "Read package.json and identify the test command.",
  wait: true,
});
console.log(turn.task.id, turn.task.status, turn.task.result ?? turn.task.error);
```

Save the task ID. Use `client.resume({ taskId, wait: true })` to collect a pending reply and `client.thread(taskId)` to read the conversation. See the [client methods and message formatting helpers](../packages/sdk/README.md#legacy-client).

## Install from local archives

From the root of a GetTomo checkout, build both packages and note the absolute archive paths printed by the last two commands.

```sh
bun install --frozen-lockfile
bun run package:cli
bun run package:sdk
```

In your app directory, install both archives together. Substitute the printed paths for your checkout and versions.

```sh
npm install /path/to/gettomo/dist/release/gettomo-0.4.0.tgz /path/to/gettomo/dist/release/gettomo-sdk-0.2.0.tgz
```

Run the [catalog check](#check-the-connection) with these builds. The examples point to the app's local executable. See [release verification](release.md#verify-and-install) for archive checks.
