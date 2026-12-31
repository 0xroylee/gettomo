# Recovering work across the CLI and SDK

[Issue #178](https://github.com/0xroylee/gettomo/issues/178) asks how a developer can safely resume work after losing a response. The most expensive mistake is submitting a second turn while trying to find the first one.

This baseline used published CLI 0.6.0 with SDK 0.3.2, then the same SDK with a local build of `a588292`. Node 24 ran the SDK consumer. Bun 1.4.4 ran the CLI. A scripted provider counted submissions without spending model quota. Repeat the checks against the requested release before closing the issue.

## Reproduce the boundary

Use a disposable checkout and empty GetTomo home. Install `gettomo@0.6.0` and `@gettomo/sdk@0.3.2` locally. Use the project CLI on PATH. Create Max with `gettomo setup` or retrieve an existing starter roster. The example intentionally submits two turns. Use a test provider.

1. Run `gettomo ask max "Check login" --no-wait --request-id retry-42 --json`. Read `task.id`, inspect with `gettomo task 1 --json`, then collect with `gettomo resume 1 --json`. Substitute your actual ID throughout.
2. Repeat the original command. The CLI returns the same task. The provider has seen one request.
3. In the same directory and home, run the following as an ES module. The SDK automatically finds the local CLI.

```js
import GetTomo from "@gettomo/sdk";

const tomo = new GetTomo();
const max = await tomo.agents.retrieve("max");
const options = { wait: false, idempotencyKey: "retry-42" };
const turn = await max.ask("Check login", options);
console.log(turn.id, turn.status);

const reopened = new GetTomo();
console.log(await reopened.agents.history(turn.id));
console.log(await reopened.agents.resume(turn.id));
const again = await reopened.agents.retrieve("max");
console.log((await again.ask("Check login", options)).id);
```

The SDK returned a second task. Its own replay returned that same second ID. Starting in an empty home with `tomo.agents.create` and reversing the client order produced the same two sends. Each client deduplicated its own retries.

## Prioritized changes and public checks

| Priority | Reproduction and impact | Smallest change and acceptance test |
| --- | --- | --- |
| High | The cross-client replay above can spend quota twice. | Keep separate receipts. Explain scope at [direct recovery](../sdk.md#recover-a-direct-turn) and in CLI help. Replay through each original client and verify one provider send per client. Reading a CLI task with `tomo.history(1)` should add zero sends. |
| Medium | Substitute `Different` for `Check login` under the existing key. CLI exits 5 with `conflict` and identifies the original task. The SDK gives `TomoError` with “Request conflicts with current state.” A caller may retry a changed prompt indefinitely. | For confirmed input mismatches, suggest replaying the original inputs. Verify the same error code and key, no additional turn and no private prompt in the hint. |
| Medium | `tomo.agents.history(1)` on the CLI task and `tomo.agents.history(999)` on a missing ID both yield `not-found`. A caller may conclude that a recorded task was lost. | Keep the [method table](../sdk.md#recover-a-direct-turn) in one place. Verify both history methods against their own task types. Wrong-scope and missing IDs must remain indistinguishable. |

## What to keep separate

- Share saved profiles, teams and the queue. A team run can have run ID 1 and lead task ID 3. The CLI shows the run in `gettomo run list --json`. Reopen with `tomo.runs.retrieve(runId)`, advance with `tomo.runs.resume(runId)` and retry the exact original `team.run` inputs. In the trial the replay returned the original run without another leader turn.
- Keep setup, runtime configuration, editable worktrees and local publication approval in the CLI. A pending provider permission must be reviewed in the runtime. Reconnecting grants no new authority.
- Keep Board assignment and publication in the optional Factory plugin. Neither direct client needs the plugin. Preserve SDK 0.3.x signatures, dependency-free installation and existing visibility checks.
