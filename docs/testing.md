# Testing

Create test folders with `testDir(prefix)`. Import `gettomo-test-support` in workspaces or use a relative import of [tests/support/tmp.ts](../tests/support/tmp.ts) under `tests/`. Call `removeTestDir(dir)` only after all fixture processes have ended. Otherwise leave cleanup to the end of the run. Set `GETTOMO_KEEP_TEST_DIRS=1` to print the root and preserve it across later runs. Remove retained roots manually after inspection.

Normal runs mark their temporary roots with a GetTomo file tied to the root name, device and inode. If a signal or `--bail` interrupts cleanup, the next normal run sweeps only matching `gtt-<pid>-<suffix>` directories with a valid marker and a confirmed dead owner. Cleanup skips changed real paths, unmarked directories (including older runs) and retained roots.

The regular test suites use `bun test` and run without credentials or access to external services. The live checks below require explicit setup.

`tests/integration/mcp.test.ts` drives the MCP handshake, tool calls, retries, workspace and host checks, and redacted errors against the scripted runtime. The MCP preview test in `tests/integration/terminal-runtimes.test.ts` uses local Git and GitHub fixtures.

## Live MCP client evaluation

Run `bun run test:mcp:agent` with a signed-in Codex CLI that supports `exec --ignore-user-config`. This opt-in suite uses model quota. It stays out of `bun run check` and the offline integration suite. To run one case, use `bun run test:mcp:agent -t recovery`.

Each trial starts an ephemeral read-only Codex client with the [GetTomo instructions](../skills/gettomo/SKILL.md) included in the prompt. It uses a temporary home for the scripted teammates and an isolated server configuration for that trial. Only the fixture's listed MCP tools have noninteractive approval. The test exercises use of the skill content, independently of host skill installation or discovery.

| Case | Required observation |
| --- | --- |
| Fresh delegation | One message to Max and the generated inspection code |
| Existing investigation | Return its code with no new dispatch |
| Equal matches | Ask the owner to choose and leave both sessions untouched |
| Lost acknowledgement | Recover the existing code with exactly one delivery in total |
| Permission blocker | Identify the permission prompt without advancing work |
| Team | One leader, one assigned teammate and one synthesis message, with the final code in the answer |

The test records tool names, statuses, elapsed time and Codex token usage. It checks actual scripted runtime sends separately. A failed tool attempt that the agent corrects can still lead to a successful task. Model choices vary between runs.

## Suites

| Suite          | Location                                        | Command                     |
| -------------- | ----------------------------------------------- | --------------------------- |
| Unit           | `apps/*/test`, `packages/*/test`                | `bun run test`              |
| Architecture   | `scripts/architecture.ts`, `tests/architecture` | `bun run test:architecture` |
| SDK coverage   | `packages/sdk/src`                             | `bun run test:coverage:sdk` |
| CLI smoke      | `tests/integration/cli-smoke.test.ts`           | `bun run test:smoke`        |
| Packaged CLI and SDK | `e2e/consumer`                             | `bun run test:e2e`          |
| Integration    | `tests/integration`                             | `bun run test:integration`  |
| Core isolation | `scripts/check-core-isolation.ts`               | `bun run test:isolation`    |
| Live (opt-in)  | `tests/live`                                    | `bun run test:live`         |

Unit tests use the public entry point (`src/index.ts`) for current behavior. Internal SDK fixtures retain coverage for older RPC clients. `tests/integration/sdk-teams.test.ts` installs both archives and runs the README under Node and Bun. Core tests provide fake implementations of the ports as Effect layers. `tests/integration/rpc-sdk.test.ts` exercises `gettomo rpc`, `@gettomo/sdk` in Bun and Node.js, and `bun run package:sdk`.

## CLI and SDK journeys with e2e.com

Use Node.js 24.8+ and the repository's Bun version. From the root, install the runner once and run the suite.

```sh
npm ci --prefix e2e --workspaces=false --ignore-scripts
bun run test:e2e
```

The command builds both release archives and installs them offline into `e2e/consumer`. The e2e.com runner invokes the installed CLI and imports the public SDK in Node. Each test has a temporary home and a scripted runtime. These tests use no browser, Slack credentials or model quota.

The suite checks CLI request conflicts, background work on an SDK-created team, SDK delegation and CLI task readback, permission recovery, cancellation and lost acknowledgements. It counts messages at the runtime boundary to catch duplicate sends even if the task list looks correct. Find the local report in `e2e/.e2e/report.json`. The CI verify job runs these journeys on code changes.

For a lost response, use the [CLI and SDK recovery audit](research/cli-sdk-recovery.md) to compare retry keys, task IDs and provider sends across clients.

The [Slack browser test](../examples/slack-dogfood/README.md#browser-checks-with-e2ecom) uses the same runner with a separate Chromium configuration. Its live mode stays outside CI.

## SDK coverage

`bun run check:verify` runs `bun run test:coverage:sdk` in CI. The gate requires **at least 90% line coverage across the SDK**. It divides covered lines by executable lines from `coverage/sdk/lcov.info` before rounding. The report includes SDK unit and integration tests. CLI subprocess code is outside this measurement.

Keep the user journey tests. Add coverage only for meaningful edge cases and regressions. Stop at 90% when the relevant risks are covered. There is no target of 100% for individual files or the package.

## Channels

`bun run test:channels:plan` checks the offline coverage plan against the CLI's canonical commands and options. It lists simulated E2E and live-smoke coverage, expected refusals and explicit skips. `bun run test:channels:e2e` runs all three channel CLI suites with loopback fixtures and a scripted runtime.

The mocked smoke tests run offline in regular checks. Live smokes are separate commands. Use the `bun --no-env-file run` invocations below to disable dotenv loading in both the outer command and smoke runner. Provide credentials through the environment for dedicated bots and test destinations. Each live smoke pins its service origins, bounds requests and handshakes, and attempts each write once. A successful run prints the unique marker. Failures during network requests, transport handshakes or response verification include a redacted timing trace without response bodies. Preflight environment validation fails immediately before any requests. If a write was attempted, search the destination for the marker before rerunning. Cleanup is off by default and runs only after delivery verification when the corresponding flag is set to `1`. Cleanup failures produce a sanitized warning. The live smokes cannot prove that an actual human owner mention will reach and authorize in GetTomo or that a Slack approval button click will deliver a `block_actions` event. The loopback suites cover simulated versions of these events.

### Slack

- `bun run test:slack` runs mocked live-smoke tests.
- `bun run test:slack:e2e` runs the built CLI with loopback Slack REST and Socket Mode, including owner commands, approval buttons and group run controls.
- `bun --no-env-file run test:slack:live` requires `GETTOMO_SLACK_LIVE_TEST=1`, `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN` and `GETTOMO_SLACK_LIVE_CHANNEL_ID`. Set `GETTOMO_SLACK_LIVE_CLEANUP=1` to delete the reply and starter.

Enable Socket Mode and give the app-level token `connections:write`. The bot needs `chat:write` to post and edit its messages and the destination's corresponding read and history scopes (`channels:read` and `channels:history` for public channels, `groups:read` and `groups:history` for private channels). Invite it to a dedicated, active, unshared channel. Slack restricts bot-token thread history in public and private channels, so `conversations.replies` can refuse readback even when writes succeed. The smoke reports that refusal and preserves the marker for inspection.

### Telegram

- `bun run test:telegram` runs mocked live-smoke tests.
- `bun run test:telegram:e2e` runs the built CLI and daemon against loopback Bot API polling and reply fixtures.
- `bun --no-env-file run test:telegram:live` requires `GETTOMO_TELEGRAM_LIVE_TEST=1`, `TELEGRAM_BOT_TOKEN` and `GETTOMO_TELEGRAM_LIVE_CHAT_ID`. Set `GETTOMO_TELEGRAM_LIVE_TEST_ENV=1` to select the official `/test/` Bot API with a bot and chat from Telegram's test environment. Set `GETTOMO_TELEGRAM_LIVE_CLEANUP=1` to delete the reply and starter.

Use a bot with an empty webhook URL and permission to send messages to the dedicated chat. Start the bot in a private chat or add it to an eligible group. The smoke checks the bot and chat, posts a silent starter, tests adding and clearing the `👀` phase reaction, and skips softly if the chat restricts reactions. It then posts a silent reply card with an inline Stop button and edits that card to clear the button. Cleanup requires permission to delete those messages.

### Discord

- `bun run test:discord` runs offline Discord safety and mocked live-smoke tests.
- `bun run test:discord:e2e` runs the built CLI and daemon against loopback Discord REST and Gateway fixtures.
- `bun --no-env-file run test:discord:live` requires `GETTOMO_DISCORD_LIVE_TEST=1`, `DISCORD_BOT_TOKEN`, `GETTOMO_DISCORD_LIVE_GUILD_ID` and `GETTOMO_DISCORD_LIVE_CHANNEL_ID`. Optionally export `GETTOMO_DISCORD_LIVE_FRIEND_BOT_TOKEN` to verify a distinct Friend bot's Gateway identity. Set `GETTOMO_DISCORD_LIVE_CLEANUP=1` to delete the reply, thread and starter.

Use a dedicated server text channel. Grant the primary bot **View Channel**, **Send Messages**, **Create Public Threads**, **Send Messages in Threads**, **Read Message History** and **Add Reactions**, including channel overrides. Cleanup also requires **Manage Threads** to delete the thread. The smoke verifies Gateway identify, heartbeat and resume before posting a quiet starter. It tests `👀` reaction add and clear, skipping softly on HTTP 403 when **Add Reactions** is absent, then creates a public thread, posts a Stop card component, edits the card to clear components, and reads back the updated card. The optional Friend bot only authenticates and connects to the Gateway.

## Terminal hosts

`tests/integration/terminal-runtimes.test.ts` runs the built executable and the real background worker with disposable terminal and provider CLIs. It checks native launch arguments, quoting, worker claims, cross-process continuity, host mismatches, provider identity drift and damaged data. Editable sessions use real temporary Git repositories. The tests cover both providers on all three hosts, the access and working directory of every provider call, refused access mismatches, simultaneous and overlapping sessions, upgrade of version 1 stores, and missing, moved, replaced, borrowed or damaged worktrees. They also check that the source checkout is left alone. For live checks, use a private test home, dedicated local host resources and a short prompt that asks for no tools. Confirm a new process can recall the first turn's test value. Keep credentials and raw provider output outside the repository.

## Architecture tests

`bun scripts/architecture.ts` checks this repository and exits 1 on any violation. `tests/architecture/boundaries.test.ts` writes small fixture repositories to a temporary directory and asserts that the checker rejects each deliberate violation:

- an adapter that declares and imports another adapter
- core depending on an adapter, and the cycle that creates
- an undeclared package, including `import type`, multi-line `import { type X }`, `export { type X } from`, `import("x")` types, imports in `.d.ts` files, `/// <reference types>` and `declare module "x"` augmentations
- a deep import (`@gettomo/core/src/internal.ts`), a named export subpath and imports through it, and a relative import into another workspace
- a non-literal `import(driver)` or template-literal `require()` in core, and a literal `require("node:fs")`
- `node:` and `bun:` imports in core, and a platform package declared by core
- a workspace without `"private": true` or a public export

Further cases confirm that a comment between `from` and the specifier, or inside `import ( ... )`, cannot hide a load; that triple-slash references are read in any attribute order; that `module.require`, `import.meta.require` and `require.resolve` are loads; that aliasing `require` or using `createRequire` is rejected; that core cannot reference `lib="dom"`; and that a file which does not parse is reported. Control cases confirm that a literal `import("@gettomo/core")` of a declared package passes, and that imports mentioned only in comments or strings are ignored.

`tests/architecture/ci-changes.test.ts` checks `scripts/classify-changes.ts` against unit cases and temporary Git repositories, covering cross-category renames (`--no-renames -z`), workspace `package.json` and `tsconfig*.json` changes, quoted filenames, two-parent PR merge commits (`HEAD^1..HEAD`), and non-PR fallbacks.

The valid fixture must pass, so each negative case shows one rule failing.

## Core isolation

`scripts/check-core-isolation.ts` copies the repository to a temporary directory, installs with `--frozen-lockfile --filter @gettomo/core`, and deletes every other workspace. It then checks that core resolves only `effect`, type checks core source with no platform types, runs core tests and builds core. It also requires core's `tsconfig.json` to keep `"types": []` without a `lib` override, and scans the built bundle: core may load only `effect`, through literal specifiers. Finally it runs canaries that must fail: the type check must reject a file that uses `process` and one that imports `@gettomo/runtimes`, and the bundle check must reject a hidden `import(driver)` of `bun:sqlite`. Pass `--keep` to inspect the copy.

## CLI end-to-end tests

Use `bun run test:integration` for a 30-second default per test. One queue scenario starts many CLI processes and can exceed Bun’s five-second default on a shared runner. Explicit per-test limits still apply.

`tests/integration/cli-e2e.test.ts` builds the CLI and drives `apps/cli/dist/gettomo.js` in fresh temporary data and working directories. Setting `GETTOMO_RUNTIME=scripted` explicitly selects the local scripted runtime from `packages/runtimes`, which exists for tests and never contacts an agent. It reads a scenario file that sets the provider catalog, replies, existing sessions, host ID and faults, and it records every session and message in SQLite so tests can check what each agent received. The suite covers:

- `bots.test.ts` covers Telegram long polling and Discord Gateway events using disposable bundles with loopback endpoints. Exercise owner checks, duplicate delivery, native reply IDs, restart, cross-channel links and group privacy. The panel CLI test checks host and directory isolation, request identity and the safe response shape.
- `slack.test.ts` covers Slack pairing, owner and bot authorization, duplicate events, scope changes, expired and replayed approval buttons, changed tool arguments, recovery before a first scan, owner DM commands, read-only routing suggestions, private briefings across restart and disable, CLI-to-thread continuity and recovery after delivery but before Slack records the new turn. A disposable copy of the bundle redirects the Slack SDK to a loopback Web API and WebSocket server.
- the demo commands with two friends on different models, delegation, `resume` and follow-ups on task #1
- memory isolation: the lead's memory is left out of its group prompt and never reaches the worker; a direct ask still includes the friend's own memory
- assignment validation: self, non-member, group and duplicate assignments are rejected, and worker replies are never parsed
- independent worker starts overlap under deterministic gates. A dependent receives only the specified results, and an unrelated slow worker cannot hold it back. Invalid graphs never start workers
- a paused or failed prerequisite cannot release dependent work. A worker's manually linked snapshot cannot flow into a dependent or a final report. Concurrent resumes and interrupted receipts produce one synthesis, and a final answer cannot delegate again
- eight concurrent processes with one request ID start one session, and lock contention is never reported as unreadable data
- unconfirmed delivery: a lost acknowledgement is confirmed by the stored agent ID; an unconfirmed send is never resent and `resume` settles it; a lost request stays blocked until `link`
- definite failures retried under the same request ID, an unreachable runtime (exit 6) and a busy session
- unreadable friend files and an unreadable database stay byte-for-byte unchanged and block only affected work; `edit` repairs a friend
- `link <friend>` tracking an existing session, and refusal to continue a session on another host
- review regressions: a session's next turn waits until the previous task's reply is recorded, an identical assignment from a later turn is rejected even while the earlier turn is still dispatching it, a retried request is checked for the same prompt and host before anything is sent, a completed lead turn settles assignments only on its own host, an unreadable receipt, assignment decision or session link anywhere in a conversation blocks every runtime call for that conversation (including a later turn's retry and a bare `resume`) and is never overwritten, a parent-link cycle is refused without looping, damaged data is reported before the runtime is contacted, a recorded assignment is not retried to a member who left the group, a later turn reports an unconfirmed earlier assignment as unconfirmed, and unrelated work stays usable
- model validation, model changes for new sessions only, `--no-wait`, timeouts, help and `--json` errors
- queued group runs: limit validation, a repeated request ID, a run pinned to another host stays queued and unsent, capability routing, a definite worker failure blocks its dependent, idempotent retry and reassignment, repeated steps send nothing, a queued run is cancelled unsent, and a changed group or lead stops a run before its first send. The scripted runtime's `rejectWorkers` makes one worker's start fail definitely
- group run limits and races: `--limit 1` holds while a turn outlives `run step` and through `gettomo resume` on the lead; cancelling one of two assignments with identical instructions; a second step during a held start does not fail the run, and a plan without `synthesize` still ends with one final report; a retry `--request-id` returns the same attempt after the replacement fails; a claimed assignment keeps its member after the step is killed and the roster changes. `holdWorkers` and `holdStart` pause the scripted runtime at a claimed start
- project notes: a credential-free label that keeps a non-default port, a linked worktree shares notes, an unrelated checkout and a directory outside Git do not, a Friend's memory never reaches another Friend, and an unreadable note is kept byte-for-byte and blocks only its project
- `slack.test.ts` also covers Slack group run controls over the loopback transport: `runs`, `run #N` with one final reply, cancel, reassignment with `to`, inert thread replies, and a final reply retried after Slack refused it but never after a cut-off post. The Telegram and Discord test checks that the same text is an ordinary prompt there

`tests/integration/terminal-runtimes.test.ts` also covers `gettomo deliver` with a real repository, real worktrees and a local bare repository. A `git` shim on `PATH` maps only the `ls-remote`, `fetch` and `push` transports of `https://github.com/acme/app.git` to the bare repository, so URL resolution stays real. A `gh` fixture records pull requests in a file. Cases include exact preview contents and exclusions, a failing check, a lost `gh` reply, a different check set, a moved base, changed work, a closed pull request with a deleted branch, a branch deleted after GetTomo pushed it, a base that moves while a check runs, a stale remote-tracking branch left untouched by preview, check commands kept out of the commit and pull request, unreadable `gh` output and redirected or unsupported remotes. Nothing leaves the machine.

## Live smoke

Set `GETTOMO_LIVE_PASEO_URL` to the WebSocket URL of a dedicated Paseo daemon before running a live test. The test commands skip when the URL is unset. The full command requires all four scenarios to run. The smoke command requires the smoke scenario. For manual filtering, set `GETTOMO_LIVE_TIER=focused` and pass `--test-name-pattern` to `bun test`. Each selected scenario still checks all its declared observations.

| Command | Coverage |
| --- | --- |
| `bun run test:live:plan` | Validates and prints the four-scenario plan offline |
| `bun run test:live:smoke` | Checks models, delegation, synthesis, discovery, route preview and resume |
| `bun run test:live` | Also checks concurrent retries and session linking, cross-home collection safety, and a multi-worker DAG |
| `bun run test:live:sweep` | Lists owned Paseo agents and workspaces whose last recorded update is more than two hours old |

Each scenario builds on a separate temporary working directory and isolated GetTomo home. It uses short prompts that ask for no tools or file access. Model selection prefers fast ready models from `gettomo models --json` and uses distinct models when both roles are auto-selected and two are available. Set `GETTOMO_LIVE_LEAD_MODEL` or `GETTOMO_LIVE_WORKER_MODEL` to override the corresponding choice with a ready `provider/model`.

Each scenario uses a separate Paseo client to archive its agents before its workspaces, then removes its local directory. Cleanup is restricted to verified `gettomo-live-<12hex>-*` directories under the canonical system temp root. Workspace archival requires the agent listing to report a total count that matches the received records. Cleanup and sweep abort archival if the Paseo SDK reports skipped or invalid directory entries. Set `GETTOMO_LIVE_KEEP=1` to preserve the local files and Paseo sessions for inspection. Scenario failures print a redacted CLI timing trace with arguments, durations and exit codes.

Run the sweep with the same `GETTOMO_LIVE_PASEO_URL` and from the same machine. Use `bun --no-env-file run test:live:sweep` to take sweep settings only from the current environment. Set `GETTOMO_LIVE_SWEEP=delete` to archive the eligible leftovers in Paseo. The default mode lists candidates without archiving anything. If `updatedAt` is missing or null, the sweep uses `createdAt`. A malformed `updatedAt` skips the item. When the sweep falls back to `createdAt`, that timestamp must be present and valid.

## Session management

The [context and handoff evidence](research/context-handoff-evidence.md) separates scripted coverage from the live checks still needed for each runtime.

The scripted CLI tests exercise discovery before linking, matching and ties, host and group changes, concurrent sends, and a watcher that observes a permission being cleared. For a live trial, set `GETTOMO_HOME` to a private test directory outside the checkout and use a dedicated working directory. Create two Friends and a group, then ask the lead to assign one read-only task. Record the worker ID. Preview a follow-up using distinctive words from the assignment, send it with a request ID and repeat the same request. Check that both commands point to the same task and the original worker session, and that the session count stays at two. Keep local prompts and provider output out of the repo.

## Background daemon

The subprocess tests start and stop the built `gettomo bridge` and `gettomo daemon` commands with a fresh `GETTOMO_HOME` and the scripted runtime. Concurrent starts contend for a single listener lock and report the same PID. Killing the listener with `SIGKILL` releases the lock so a new process can start. Starting from another project switches the listener to that project's canonical directory.

Bridge tests check that the listener advances queued `@team` runs and inspect the runtime's recorded messages for unexpected sends. Damaged `coordinator.db` fixtures must report a blocked operation and preserve the original database byte for byte. State tests also verify that malformed legacy schemas cannot commit a migration.

## CLI smoke tests

`tests/integration/cli-smoke.test.ts` builds the CLI, checks the `gettomo` bin and its `#!/usr/bin/env bun` shebang, runs `--help`, `--version` and an unknown option against the built file, and runs `bun run dev --help`. Each process has a 20 second timeout.

## CI

See the [proposed GitHub Review evidence policy](design/github-review-ci-evidence.md) for deciding when an existing CI result answers a specific test request. The current plugin reports observed steps and leaves repeat decisions to the reviewer.

`.github/workflows/ci.yml` runs on every pull request, on pushes to `develop`, and on `workflow_dispatch`:

- `changes` runs `scripts/classify-changes.ts` with `git diff --no-renames -z` on pull requests, and enables both `code` and `core` on `develop` pushes, manual runs, or if the base diff cannot be resolved.
- `docs` runs `bun install --frozen-lockfile`, `git diff --no-renames --check`, and `bun run format:check` when every changed file matches `*.md` or `brand/**`.
- `verify` installs with the frozen lockfile and runs `bun run check:verify` when code or config files changed. It also installs the [standalone Slack pilot](../examples/slack-dogfood/README.md) from its npm lockfile and runs its type check and tests against loopback Slack and a scripted runtime.
- `core-isolation` calls the reusable `.github/workflows/core-isolation.yml` on a clean runner when `code` is true and changes touch `packages/core/**`, `scripts/**`, `tests/architecture/**`, root or workspace `package.json` or `tsconfig*.json`, `bun.lock`, `bunfig.toml`, or `.github/workflows/**`.
- `check` is the single required status check. It fails unless `changes` succeeded and the expected downstream jobs succeeded while inactive branches stayed `skipped`.

`.github/workflows/release-e2e.yml` runs on `v*` tag pushes and `workflow_dispatch`. Its `verify` job runs `bun run check`, `bun run package:cli`, and `scripts/verify-release.ts` in parallel with four `integration` matrix shards driven by `scripts/integration-shards.ts`.
