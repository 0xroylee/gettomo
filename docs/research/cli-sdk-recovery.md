# Recovering work across the CLI and SDK

[Issue #178](https://github.com/0xroylee/gettomo/issues/178) asks how a developer can safely resume work after losing a response. The most expensive mistake is submitting a second turn while trying to find the first one.

[#181](https://github.com/0xroylee/gettomo/pull/181) used published CLI 0.6.0 with SDK 0.3.2, then the same SDK with a local CLI build of `a588292`. Node 24 ran the SDK consumer. Bun 1.4.4 ran the CLI. A scripted provider counted submissions. [#183](https://github.com/0xroylee/gettomo/pull/183) added the CLI warning and SDK error hints without changing receipt scopes.

## Installed results on 2027-01-01

Eight clean consumer runs used Node 24.24.0, Bun 1.4.4 and a scripted provider. Each pairing ran once CLI first and once SDK first, with fresh homes and separate CLI processes and SDK instances. Local archives came from [`0e8b7ea`](https://github.com/0xroylee/gettomo/commit/0e8b7ea171f83bd22d45fa4c671751790547e95c) and retained the published version labels. None is the [#177](https://github.com/0xroylee/gettomo/issues/177) release.

| Installed CLI / SDK | Cross-client warning in `ask --help` | SDK conflict and history errors |
| --- | --- | --- |
| Published 0.6.0 / published 0.3.2 | Absent | Generic |
| Local CLI / published 0.3.2 | Present | Generic |
| Published 0.6.0 / local SDK | Absent | Recovery hints for direct conflicts and history lookup. Generic team conflict. |
| Local CLI / local SDK | Present | Recovery hints for direct and team conflicts and history lookup |

In all eight runs, the first client got task 1 and the other got task 2. Both returned `running`, inspection found the right ID and collection returned `completed`. Each exact retry recovered its own ID. The runtime recorded two sends total, including after changed-input and wrong-history checks. Missing and out-of-scope history produced identical `not-found` errors with exit code 3. **Upgrading only the CLI leaves SDK error wording unchanged.**

To identify the tested builds, compare SHA-256 digests after `bun run package:cli` and `bun run package:sdk` on the recorded revision.

| Local archive | SHA-256 |
| --- | --- |
| `gettomo-0.6.0.tgz` | `25c1b2a719d84cf768fa5639758b0346c0ebbaa9fffd4a8f5f1ac3f222387b2b` |
| `gettomo-sdk-0.3.2.tgz` | `68cb35df3c487a0e6a64d1b2b1a92fba69affe616760856a86880e9a7758d03b` |

## Reproduce the boundary

Use a disposable consumer checkout with its own `package.json`. Run `bun add gettomo@0.6.0 @gettomo/sdk@0.3.2` there, substituting archive paths for local builds. Keep Bun 1.4.4+ on PATH even for a Node consumer. Use the [scripted runtime](../../tests/integration/scripted-cli.ts) with one ready model.

```sh
export PATH="$PWD/node_modules/.bin:$PATH"
export GETTOMO_HOME="$(mktemp -d)"
export GETTOMO_RUNTIME=scripted
export GETTOMO_SCRIPTED_SCENARIO="$GETTOMO_HOME/scenario.json"
printf '%s\n' '{"providers":[{"id":"codex","enabled":true,"status":"ready","label":"Codex","models":[{"id":"gpt-6.2-sol","label":"Sol","isDefault":true,"aliases":[]}]}]}' > "$GETTOMO_SCRIPTED_SCENARIO"
```

After submitting work, count runtime sends with `bun -e 'import { Database } from "bun:sqlite"; const db = new Database(process.env.GETTOMO_SCRIPTED_SCENARIO + ".state.db", { readonly: true }); console.log(db.query("SELECT COUNT(*) AS sends FROM messages").get()); db.close();'`. The example intentionally submits two turns.

1. For offline setup, run `gettomo init --json`, `gettomo create max --preset engineer --model codex/gpt-6.2-sol --json`, then `gettomo list --json`. With a fresh fixture, the clean SDK equivalent is `await tomo.models.list()` and `await tomo.agents.create({ name: "max", role: "Check login", model: "codex/gpt-6.2-sol" })`. Use `gettomo list --json` to check that profile. The SDK discovers the project CLI. For interactive setup with a supported host, see [guided setup](../quick-start.md#guided-setup).
2. Run `gettomo ask max "Check login" --no-wait --request-id retry-42 --json`. Save its `task.id` and inspect with `gettomo task <id> --json`. Run `gettomo resume <id> --json` as a new process in the same checkout with the same home, runtime and host to collect the reply. Use the actual ID and omit the prompt. A prompt requests a follow-up.
3. Simulate losing the initial response by discarding its output. Repeat the exact CLI ask. It should return the same task ID and the runtime should have seen one send. When available, `await tomo.history(cliId)` should return its history without sending anything.
4. In the original directory and home, save the following as `recover.mjs`. Run `node recover.mjs ask`, then `node recover.mjs collect <sdk-id>` with the printed ID. Repeat `node recover.mjs ask` to exercise replay after both SDK processes have exited.

```js
import GetTomo from "@gettomo/sdk";

const tomo = new GetTomo();
const [, , phase, id] = process.argv;
if (phase === "ask") {
  const max = await tomo.agents.retrieve("max");
  const turn = await max.ask("Check login", { wait: false, idempotencyKey: "retry-42" });
  console.log(turn.id, turn.status);
} else if (phase === "collect") {
  console.log(await tomo.agents.history(Number(id)));
  console.log(await tomo.agents.resume(Number(id)));
}
```

Repeat in a fresh home and scenario with SDK setup and submission first. For an explicit SDK `threadId`, persist it alongside the key and pass it on every retry. SDK receipts include the thread scope. See the [SDK call options](../../packages/sdk/src/gettomo.ts#L37-L41) and [RPC receipt lookup](../../apps/cli/src/rpc.ts#L838-L856).

The equivalent wait flags are CLI `--no-wait --timeout 10` and SDK `{ wait: false, timeoutMs: 10000 }`. CLI `ask` and `resume` return the turn report in JSON with `task.id`, `task.status` and `task.result`. SDK `ask` and `agents.resume` return `id`, `status`, `result` and the underlying `report`. Inspecting a recorded ID and collecting its pending reply are distinct operations on both clients. See [CLI wait options and report](../../apps/cli/src/cli-context.ts#L259-L269), [SDK reply](../../packages/sdk/src/gettomo.ts#L56-L65) and [direct recovery](../sdk.md#recover-a-direct-turn).

## Team recovery in the same consumer

Create `eng` with `tomo.teams.create({ name: "eng", lead: "alex", agents: { alex: "Lead", qa: "Test" } })`. Call `team.run("Review", { wait: false, limit: 2, idempotencyKey: "queue42" })`. Retrieve the team with a new client and replay. Verify the same ID via `tomo.runs.list()` and `tomo.runs.retrieve(id)`. Changing only the limit to 3 must return `conflict` with exit code 5. Only the local CLI and SDK together named the original team, goal, limit and key as inputs to preserve.

Add `"faults":{"await":"permission"}` to the top level of the scenario before `tomo.runs.resume(id)`. In all eight runs, resume and a subsequent lookup returned `needs-attention`. Removing the fault and resuming returned `completed` with unchanged task IDs and one additional send for the entire team exercise. This simulates an owner resolving a runtime prompt.

## Highest priority · unintended thread continuation

In a fresh scenario after setup, run the following with the same `tomo` constructor as above.

```js
const max = await tomo.agents.retrieve("max");
await max.ask("first", { threadId: "ticket-42", idempotencyKey: "event-1" });
const again = await new GetTomo().agents.retrieve("max");
await again.ask("independent", { idempotencyKey: "ticket-42" });
```

In all three pairings with at least one published component, the second task silently had `report.task.parentId === 1` and the runtime saw two sends. An unrelated request can inherit earlier conversation context. The local pair returned `conflict` with key `ticket-42`, suggested an unused key or explicit thread and kept the count at one.

Ship the [#196 guard](https://github.com/0xroylee/gettomo/pull/196) in both components. Until then use distinct values for new request keys and existing thread names. Require the one-send rejection above on the upgraded pair. Then specify `threadId: "ticket-42"` on the second call to continue deliberately. Replaying the recorded request must return its original ID without a third send. See the [compatibility regression](../../tests/integration/sdk-teams.test.ts#L109).

## Other prioritized changes and public checks

| Priority and status | Reproduction and impact | Smallest change and public acceptance test |
| --- | --- | --- |
| High. Separate receipts confirmed. CLI warning fixed in source. | Repeat the same key and prompt through both clients as above. Two sends can spend quota twice while a developer tries to recover one task. | Keep separate receipts. The [CLI quick start](../quick-start.md#recover-a-direct-cli-ask) now covers lost-ID recovery and links to [direct recovery](../sdk.md#recover-a-direct-turn). Follow the link and use `gettomo ask --help` to find the same-client warning. Replay through each original client and verify one send each. `tomo.history(cliId)` must add zero sends. See the [scope regression](../../tests/integration/sdk-teams.test.ts#L49) and [CLI help](../../apps/cli/src/help.ts#L262). |
| Medium. Mismatch hint fixed in source SDK. | Substitute `Different` for `Check login` under the same key and thread. CLI exits 5 with JSON `error.code` of `conflict` and identifies the original task. Published SDK 0.3.2 threw `TomoError` with “Request conflicts with current state.” A caller may retry changed work indefinitely. | Keep a specific hint for confirmed mismatches. Verify SDK `code: "conflict"`, `exitCode: 5`, the original `idempotencyKey` and zero extra sends. A source SDK build should suggest replaying original inputs or using a new key for new work, omit prompt text and leave a different teammate's bound-thread conflict unchanged. See the [mismatch regression](../../tests/integration/sdk-teams.test.ts#L49) and [SDK error mapping](../../packages/sdk/src/client.ts#L242-L248). |
| Medium. History hint fixed in source SDK. | Call `tomo.agents.history(cliId)` and `tomo.agents.history(missingId)`. Both yield `not-found`, so users may mistake a method mismatch for lost work. | Keep the canonical recovery table and both methods. Verify `tomo.history(cliId)` and `tomo.agents.history(reply.id)` return their own `rootId`. For wrong-scope and missing IDs, compare `code`, exit code and message. They must remain identical and send nothing. A source SDK build should name both methods and the connection settings. See the [history regression](../../tests/integration/sdk-teams.test.ts#L157). |

## What to keep separate

- Share saved profiles, teams, the ledger and the queue. A team run ID identifies the run and task IDs identify its turns. An SDK run appears in `gettomo run list --json`. `tomo.runs.list()` lists only visible SDK runs. Inspect with `tomo.runs.retrieve(runId)` and advance with `tomo.runs.resume(runId)`. Replaying the same `team.run` goal, team, key and limit should return the original run without another leader turn. See the [lookup](../../tests/integration/sdk-teams.test.ts#L568) and [permission recovery](../../tests/integration/sdk-teams.test.ts#L614) regressions.
- Keep the interactive wizard, runtime configuration and local editable worktrees in the CLI. A pending provider permission is reviewed in the runtime. For an offline check, pause a run with the scripted permission fault, verify inspection leaves work paused, clear the fault and resume the same ID. Require the original task IDs and send count. See the [packaged journey](../../e2e/consumer/gettomo.e2e.ts#L104).
- Keep Board assignment and local PR publication approval in the [optional Factory plugin](../../plugins/vercel-factory/README.md). Both direct workflows work without plugins. Preserve SDK 0.3.x signatures, zero runtime dependencies and existing permissions and visibility checks.

## Pending release checks

Repeat the public cases in a clean consumer outside the repository with the CLI 0.7.0 candidate and the **published** SDK 0.3.2. Record the occupied-thread behavior separately. Upgrading either component alone still allowed the unintended continuation. Require the one-send guard and team conflict hint with both fixes installed. Check the updated SDK’s direct conflict and history hints with both the old and new CLI. Keep legacy SDK error text acceptable on the published pairing and require stable codes, successful recovery and identical treatment of missing and out-of-scope IDs. Require the CLI cross-client warning in the candidate's installed help. The source archive CI check exercises a different SDK build despite the same version number.

Record the candidate commit, archive digest and results of `bun run check:release`, then verify the candidate with the CLI 0.6.0 archive and the unchanged SDK across clean install, upgrade and rollback. Release and post-publication checks belong to [#177](https://github.com/0xroylee/gettomo/issues/177). See [release verification](../release.md#verify-and-install).
