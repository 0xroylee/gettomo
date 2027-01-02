# Embed a GetTomo team in TypeScript

Give a leader one goal. The leader can answer directly, delegate independent work in parallel or wait for a prerequisite before assigning the next task. GetTomo records each turn and asks the leader to summarize successful assignments.

## Run a review

Use Node.js 20+ or Bun 1.4.4+. The local CLI needs Bun 1.4.4+ on PATH, including for Node apps. Start Paseo and sign in to a provider or [choose a terminal runtime](terminal-runtimes.md#choose-a-host). Open a trusted checkout with a `package.json`. No chat connection or prior teammate setup is required.

```sh
npm install @gettomo/sdk@0.3.2 gettomo@0.7.0
```

Save this as `review.mjs` and run `node review.mjs` or `bun review.mjs`. Each turn uses provider quota. [Review runtime permissions](configuration.md#what-is-not-protected) before using a sensitive checkout.


```ts
import GetTomo from "@gettomo/sdk";

const tomo = new GetTomo();
const team = await tomo.teams.create({
  name: "release",
  lead: "mira",
  agents: {
    mira: "Delegate the API and test reviews, then summarize the risks.",
    api: "Review APIs and business logic.",
    qa: "Find missing tests and edge cases.",
  },
});

const run = await team.run("Review this repository before release.");
console.log(run.result ?? [`Run #${run.id} (${run.status})`, run.error].filter(Boolean).join(" · "));
```

Each role string also describes the teammate to the leader. To share a shorter description, supply `{ role, description }`. The leader sees that description and receives verified results. Only group teammates who can share those results.

GetTomo saves these profiles in the CLI roster. Run `./node_modules/.bin/gettomo group show release` to inspect the team. Repeating a matching definition preserves memory and avatars. A conflicting definition raises `TomoError`. Check the saved settings before choosing a new name or updating them through the CLI. If creation was interrupted, retry the identical definition to fill missing entries.

## Control the connection and model

The client uses the current working directory and the CLI's saved runtime settings. It checks for a project-local executable in the checkout and its parents, then searches PATH. Supply an explicit `command` to override discovery. Set `cwd`, `home`, `runtime`, `hostId` and `paseoUrl` from trusted app configuration. The client pins the first host and closes its worker after each call.

```ts
console.table(await tomo.models.list());
const configured = new GetTomo({ model: "provider/model" });
const reviewer = await configured.agents.create({
  name: "reviewer",
  role: "Identify missing integration tests.",
  description: "Test coverage",
});
```

Use a full ID from the ready models. An agent's explicit model takes priority over the client model. With neither override, GetTomo keeps a saved agent's binding or picks the only ready default for a new agent. Zero or multiple defaults require a choice.

## Set an agent avatar

Avatar overrides require SDK 0.3.1 and CLI 0.5.2 or later. To test locally, install both generated archives as described in the [release guide](release.md#build).

```ts
import GetTomo, { avatar, type AgentDefinition } from "@gettomo/sdk";

const tomo = new GetTomo();
const reviewer = {
  name: "reviewer",
  role: "Identify missing integration tests.",
  avatar: avatar.winkfold.doodles,
} satisfies AgentDefinition & { name: string };

await tomo.agents.create(reviewer);
await tomo.agents.create({ ...reviewer, avatar: avatar.off });
```

If your app posts its own replies, it controls how avatars appear. You can also use an HTTPS image URL, a Slack shortcode such as `:rocket:`, or a specific Winkfold character such as `` `${avatar.winkfold.doodles}/winking` ``. Winkfold choices are saved as image URLs. Repeating a matching agent definition with `avatar` omitted preserves the saved override. `avatar.off` clears it and restores the configured avatar fallback.

## Ask a teammate

```ts
const api = await tomo.agents.retrieve("api");
const reply = await api.ask("List the changed endpoints.", {
  threadId: "pr-42",
  idempotencyKey: "head-abc123",
});
console.log(reply.status, reply.result);
```

Use the same thread ID and a new key for a follow-up. Without a thread ID, the key also names the new thread. If that name is occupied, an exact retry reuses the recorded turn and a new request gets a `conflict` before sending. This check needs CLI 0.7.0 and an SDK release later than 0.3.2. With SDK 0.3.2, an independent request can append to an occupied thread even with CLI 0.7.0. For independent work without a thread ID, choose a fresh key that is also unused as a thread ID. [Recover a direct turn](#recover-a-direct-turn) through the client that started it. The [Slack example](../examples/slack.ts) maps verified DM events to stable IDs. The app owns authentication and duplicate reply prevention.

## Recover a direct turn

**Retry through the original client.** A CLI `--request-id` and an SDK `idempotencyKey` with the same text can start two separate turns, even for the same teammate in the same checkout.

Save the client, teammate, prompt, thread ID if supplied, and key before sending. Reopen the same home, checkout, runtime and host. If you received an ID, inspect it first.

| Started with | Read progress | Collect the pending reply |
| --- | --- | --- |
| `gettomo ask max … --no-wait --json` | `gettomo task <id> --json` or `tomo.history(taskId)` | `gettomo resume <id> --json` |
| `max.ask(prompt, { wait: false, idempotencyKey })` | `tomo.agents.history(reply.id)` | `tomo.agents.resume(reply.id)` |

An `unavailable` error from a direct send can mean the runtime received the message but lost the acknowledgement. If you have no task ID, repeat the original call with the exact inputs and key. A `conflict` can mean that the original prompt differs. Check the saved request before choosing a new key for new work. For `not-found`, check the client, history method and connection settings before resubmitting. Resolve pending permissions in the runtime.

## Resume a team run

Use `tomo.runs.retrieve(id)` to inspect a team run. `tomo.briefing()` covers direct SDK conversations in the current checkout on the connected runtime and host. In the CLI, `gettomo run list` shows runs in the selected GetTomo home. `gettomo briefing` shows individual turns, so one team run can appear as several entries.

```ts
const saved = await tomo.teams.retrieve("release");
const started = await saved.run("Review the release notes.", {
  wait: false,
  idempotencyKey: "release-notes-42",
  limit: 2,
});
console.log(started.id);
const latest = await tomo.runs.resume(started.id);
for (const task of latest.tasks) console.log(task.agent, task.status, task.result);
console.log(latest.status, latest.result, latest.error);
```

- Save the run ID separately from task IDs. Use the same GetTomo home, checkout, runtime and host after a restart. Retrieving a run reads its current state without advancing it.
- By default, `team.run` and `run.resume` wait up to 60 seconds. Set `timeoutMs` from 1 to 600000. Set `limit` from 1 to 8 for concurrent assignments. The default is 4.
- With `wait: false`, the SDK starts the leader and returns control. A [coordinator daemon](coordinator.md) can advance the queue. Otherwise call `tomo.runs.resume(id)`. The returned object is a fresh snapshot.
- `run.result` is the final answer. A planning reply in `run.tasks` does not mean the team finished. If a permission is pending, resolve it in the runtime before resuming. For uncertain delivery, inspect the original run and resume it. Avoid starting a new request while delivery is unknown.
- `run.cancel()` or `tomo.runs.cancel(id)` cancels unsent work. Already dispatched turns can finish. Inspect the recorded tasks and `gettomo run show <id>` for details.
- Save the exact goal and key before submitting durable work. If the response is lost, repeat the original call with the same team, key, goal and limit. Use a new key for new work. Team keys are unique in the home and allow 1–117 letters, digits, periods, colons, underscores and hyphens, starting with a letter or digit.
- A rejected call throws `TomoError`. Check its `code`. A rejected `agent.ask` or `team.run` also carries the chosen `idempotencyKey`, including when the SDK generated it. A returned run can also be blocked or failed. Check `run.status` and `run.error` before publishing its result.

## Recover after an interruption

With SDK 0.3.2 and CLI 0.5.6 or later, `tomo.runs.list()` returns an array of `RunSummary` records in ascending ID order. Each contains `id`, `team`, `idempotencyKey` and `status`. The call does not return prompts, results or task details. It never starts or resumes work. Older CLIs still support the previous SDK operations. Upgrade the CLI to use this method.

The list uses the same visibility rules as `retrieve`. Reopen the same home, checkout, runtime and host. Runs outside that scope or with inaccessible sessions are omitted. An unreadable queue blocks the call. `gettomo run add` reserves the `sdk:` request ID prefix for SDK team runs. Older CLI runs with this prefix can still appear in the SDK list and accept exact CLI replays.

After creating the `release` team above, save this as `recover.mjs`. Run `node recover.mjs start` once. Exit the app, then run `node recover.mjs inspect` from the same directory. If the runtime requests permission, review it there. Run `node recover.mjs resume` when ready to continue.

```js
import GetTomo, { runStatus } from "@gettomo/sdk";

const tomo = new GetTomo();
const key = "release-notes-42";
const mode = process.argv[2];
if (mode === "start") {
  const team = await tomo.teams.retrieve("release");
  const run = await team.run("Review the release notes.", {
    idempotencyKey: key, wait: false, limit: 2,
  });
  console.log(run.id, run.status);
} else if (mode === "inspect" || mode === "resume") {
  const match = (await tomo.runs.list()).find(r => r.idempotencyKey === key);
  if (!match) throw new Error("No visible match. Check the home, checkout and host.");
  const run = mode === "resume"
    ? await tomo.runs.resume(match.id)
    : await tomo.runs.retrieve(match.id);
  if (run.status === runStatus.needsAttention) {
    console.log("Review pending permissions in the runtime before resuming.");
  } else {
    console.log(run.id, run.status, run.result ?? run.error);
  }
} else {
  throw new Error("Choose start, inspect or resume.");
}
```

If the app exits before receiving an ID, repeat `start` with the original inputs and key. It reuses the existing run if one was recorded. For a different review, choose a new key and persist it before sending the request. Keep keys free of credentials and private prompt text.

## Migrate from SDK 0.2

Upgrade both packages together. SDK 0.3 requires CLI 0.5.0 or later. Existing rosters, tasks and CLI commands remain available. Keep SDK 0.2 installed for applications still using its public factories until their imports and call sites are migrated.

| SDK 0.2 | SDK 0.3 |
| --- | --- |
| `createTomoClient(options)`, `space(options)`, manual `close()` | `new GetTomo(options)` with automatic worker cleanup |
| `catalog()` | `agents.list()`, `teams.list()`, `models.list()` on the client |
| `bot({ name, model, role })` | `await tomo.agents.create({ name, model, role })` or retrieve an existing preset by name |
| `thread.ask({ prompt, requestId })` | `agent.ask(prompt, { threadId, idempotencyKey })` |
| `space.resume({ operationId })`, `space.history(id)` | `tomo.agents.resume(id)`, `tomo.agents.history(id)` |
| `space.briefing()` | `tomo.briefing()` for direct Space work |
| `client.ask({ target: "@team", ... })` | `(await tomo.teams.retrieve("team")).run(goal)` |
| `client.stop(taskId)` | `tomo.runs.cancel(runId)` for new team runs |
| `goal`, `threadGroup`, `parallel`, `sequence`, `branch` | Use a leader for delegation or ordinary TypeScript control flow and distinct thread IDs |

For older team tasks use `gettomo resume <task-id>`. A task ID from the old client is not a queue run ID.

## Install from local archives

From the GetTomo repository, run `bun run package:cli` and `bun run package:sdk`. In the consumer project, install both paths together.

```sh
npm install /path/to/gettomo/dist/release/gettomo-0.7.0.tgz /path/to/gettomo/dist/release/gettomo-sdk-0.3.2.tgz
```

See [release verification](release.md#verify-and-install) for offline checks.
