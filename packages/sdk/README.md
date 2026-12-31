# @gettomo/sdk

Define a local team in TypeScript and give its leader one goal. GetTomo records the work and returns the final report.

## Run a review

In a trusted project, start your local runtime and sign in to a provider. Use Node.js 20+ or Bun 1.4.4+. The CLI needs Bun 1.4.4+ on PATH even when the app runs under Node.

```sh
npm install @gettomo/sdk@0.3.2 gettomo@0.5.6
```

Save this as `review.mjs` and run `node review.mjs` or `bun review.mjs`. Use fresh names if your home already contains these profiles. Each model turn uses provider quota.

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

Creation saves profiles in the CLI roster. Repeating a matching definition reopens it. A conflicting definition throws `TomoError` and preserves the original.

The leader can answer directly or delegate. When it delegates, GetTomo waits for successful assignments before requesting one final report. Only include teammates allowed to share their results.

## Ask an agent or a saved team

If you used `gettomo setup` to create Max and the engineering team, you can reuse them.

```ts
const max = await tomo.agents.retrieve("max");
const reply = await max.ask("Which command runs the tests?");
const engineering = await tomo.teams.retrieve("engineering");
const review = await engineering.run("Check the release notes.");
```

For a direct turn, save an `idempotencyKey` before calling `max.ask(prompt, { idempotencyKey })`. If the response is lost, repeat the same SDK call with the original inputs, including any `threadId`. Switching to CLI `ask --request-id` with the same key can send a second request.

Once you have the ID, read the turn with `tomo.agents.history(reply.id)` and collect a pending reply with `tomo.agents.resume(reply.id)`. For a task started in the CLI, read it with `tomo.history(taskId)` and collect it with `gettomo resume <taskId>`.

## Set a reply avatar

With CLI 0.5.2 or later and SDK 0.3.1 or later, pass `avatar` when calling `tomo.agents.create`. Use an HTTPS image, a Slack emoji such as `:rocket:`, or a Winkfold choice. Omit the field to keep a shared profile’s current avatar. Import `avatar` from `@gettomo/sdk` and pass `avatar.off` to reset it. Apps that post their own replies control how the avatar appears.

## Choose a model

New agents use the single default among ready providers. With no unique default, inspect `await tomo.models.list()` and pass a full model ID to `new GetTomo({ model: "provider/model" })`. An agent can override it with `{ role: "Review tests", model: "provider/other" }`. Omit overrides to reuse saved bindings.

## Recover a run

```ts
const started = await team.run("Check the release notes.", {
  wait: false,
  idempotencyKey: "release-42-notes",
});
const latest = await tomo.runs.resume(started.id);
console.log(latest.status, latest.result, latest.tasks);
```

Save the ID and your idempotency key. With CLI 0.5.6 or later, a restarted app can find the same run without submitting the goal again.

```ts
const reopened = new GetTomo();
const runs = await reopened.runs.list();
const match = runs.find(run => run.idempotencyKey === "release-42-notes");
if (match) console.log(match.id, match.team, match.status);
```

Use the same home, checkout, runtime and host. Each summary includes only `id`, `team`, `idempotencyKey` and `status`. Listing and retrieving runs do not advance work. Use `resume(id)` to advance the existing run and `cancel(id)` to stop unsent assignments. Already dispatched turns can finish. Review pending permissions in the runtime before resuming.

If the first call lost its response, retry with the exact same team, goal, limit and key. A fresh key can start a second run. See [Recover after an interruption](https://github.com/0xroylee/gettomo/blob/v0.5.6/docs/sdk.md#recover-after-an-interruption) for a runnable example.

See the [SDK guide and migration notes](https://github.com/0xroylee/gettomo/blob/v0.5.6/docs/sdk.md) for permissions, timeouts, retries and the SDK 0.2 migration.
