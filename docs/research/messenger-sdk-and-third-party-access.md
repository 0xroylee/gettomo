# Messenger SDK and third-party integration research

Date: 2026-12-25
Branch inspected: `feat/cross-channel-turn-ux` at commit `ec3a7f9`

## Short answer

Yes, we can open both a third-party client boundary and a Messenger SDK, provided we separate two roles that look similar on the whiteboard and behave very differently in GetTomo's codebase:

1. **Client integrations driving GetTomo from the outside.** Personal agents such as Muse, OpenClaw, Claude Code, or Codex, IDE panels such as Paseo's workspace panel, and CI or local scripts already own their user interface. They want GetTomo as headless session middleware across Paseo, Orca, Herdr, and Rex. The right path here is already on the roadmap: `gettomo mcp` over stdio in `v0.4.0` from issue `#49`, followed by a zero-Effect `@gettomo/sdk` client in `v1.0.0` from issue `#54`.
2. **Messenger plugins acting as a chat headquarters.** Apps such as WhatsApp, Matrix, Linear, Feishu, Microsoft Teams, Mattermost, or GitHub comments sit on the channel side. Here a human owner types in chat, and GetTomo's coordinator must still own pairing, 1-on-1 DM verification, binding revisions, durable-before-ack queuing, live checklists, Stop controls, and read-only session enforcement. We should **not** expose raw core access or adopt Vercel's `chat` SDK `Adapter` interface as our plugin contract. Instead, GetTomo should keep the durable queue and security state machine inside `@gettomo/channels` and talk to out-of-process messenger bridges over a narrow stdio JSON-RPC transport contract.

---

## 1. How third parties can use GetTomo today

Today GetTomo exposes zero HTTP, WebSocket, Unix-socket, IPC, or MCP servers and publishes zero library packages to npm. External tools can integrate only by spawning the `gettomo` CLI subprocess.

### 1.1 Subprocess CLI with `--json` and `--request-id`

Every command in `commandTable` plus `setup` accepts the global `--json` flag, see [args.ts](../../apps/cli/src/args.ts#L19-L22) and [cli.ts](../../apps/cli/src/cli.ts#L575-L1457). Only `help`, `--help`, and `--version` bypass `commandTable` and reject `--json`, see [cli.ts](../../apps/cli/src/cli.ts#L1495-L1525).

- **Structured stdout and exit codes.** Passing `--json` disables ANSI colors and spinners, writes pretty-printed JSON on `stdout`, and formats errors as `{ "error": { "code", "message" } }` with exit codes `0` through `6` mapped in [errors.ts](../../packages/core/src/errors.ts#L6-L48) and [cli.ts](../../apps/cli/src/cli.ts#L234-L257).
- **Polling streams.** `gettomo sessions --watch --json` and `gettomo inbox --watch --json` poll every 5 seconds and emit NDJSON lines only when the serialized snapshot changes, see [cli.ts](../../apps/cli/src/cli.ts#L1739-L1748).
- **Idempotent writes.** `ask`, `resume`, `route --send`, `run add`, `run retry`, and `panel` accept `--request-id` matching `/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/`, see [service.ts](../../packages/core/src/service.ts#L53) and [runs.ts](../../packages/core/src/runs.ts#L28). Inside [sqlite-ledger.ts](../../packages/storage/src/sqlite-ledger.ts#L434-L610), `claim()` runs in a `BEGIN IMMEDIATE` transaction over `UNIQUE (request_scope, request_id)`. A repeated request with an already `delivered` receipt returns the existing task with exit code `0` without calling the runtime again. A mismatched prompt, target, host, or `--edit` mode fails with exit code `5` `conflict`, see [service.ts](../../packages/core/src/service.ts#L500-L542).

### 1.2 The existing headless client projection: `gettomo panel --json`

`gettomo panel --json` in [panel.ts](../../apps/cli/src/panel.ts#L1-L414), built for the native Paseo workspace panel in issue `#23`, is GetTomo's closest existing model for an untrusted client API.

What `panel` already gets right:

- **Mandatory JSON and host pinning.** It requires `--json` and accepts `--host-id <id>`, failing with exit code `5` `conflict` when the active runtime host does not match, see [cli.ts](../../apps/cli/src/cli.ts#L606-L616) and [panel.ts](../../apps/cli/src/panel.ts#L294-L296).
- **Routing isolation.** `panel` prepends `"panel:"` to `--request-id`, see [panel.ts](../../apps/cli/src/panel.ts#L316). Core registers `"panel:"` in `ADAPTER_REQUEST_PREFIXES` alongside `"slack:"`, `"telegram:"`, `"discord:"`, `"discord-slash:"`, and `"daemon:"` in [model.ts](../../packages/core/src/model.ts#L392-L401), so `gettomo ask --reuse` never hijacks a panel-owned session by topic similarity, see [directory.ts](../../packages/core/src/directory.ts#L102-L108).
- **Workspace scoping and redaction.** Default snapshots, `--request-id`, and `--collect` omit prompt text, reply text, `MEMORY.md`, tool arguments, and filesystem paths, see [panel.ts](../../apps/cli/src/panel.ts#L110-L127) and [panel.ts](../../apps/cli/src/panel.ts#L393-L412). `--thread <task-id>` reads ledger turns via `Friends.readThread` only after verifying that every live session in that conversation belongs to the current `cwd`, see [panel.ts](../../apps/cli/src/panel.ts#L321-L336). `sanitizePanelError` maps all storage, argument, and runtime failures to a fixed allowlist of generic messages, see [panel.ts](../../apps/cli/src/panel.ts#L147-L286).

Where `panel` stops short for general third-party clients:

- It cannot send follow-up prompts to an existing session because `--collect` calls `Friends.resume` without a prompt and waits at most `500ms`, see [panel.ts](../../apps/cli/src/panel.ts#L310).
- It has no event stream for turn transitions, checklist progress, or stalls.
- It cannot inspect or answer Paseo tool permission prompts via `pendingTool` and `decideTool` in [permissions.ts](../../packages/core/src/permissions.ts#L7-L61), manage project notes, inspect queued team runs, or call `suggest` and `route`.
- Every call spawns a fresh Bun CLI process against the 6.2 MB bundle noted in issue `#64`.

### 1.3 Why third parties cannot import `@gettomo/*` or read SQLite directly

Two hard guardrails block unofficial integration paths today:

- **Closed workspace manifests and single-file release tarball.** [scripts/architecture.ts](../../scripts/architecture.ts#L356-L363) requires every workspace in `apps/*` and `packages/*` to set `"private": true` and export only `"."`. At release time, [scripts/package-cli.ts](../../scripts/package-cli.ts#L22-L55) bundles `apps/cli/src/main.ts` into one `gettomo.js` executable with no `exports` field and no `dependencies`, and [scripts/verify-release.ts](../../scripts/verify-release.ts#L34-L75) fails the build if the tarball contains anything beyond `README.md`, `gettomo.js`, and `package.json`.
- **Direct SQLite access triggers exit-4 lockouts or corrupts runtime coupling.** `$GETTOMO_HOME` contains `friends.db`, `runs.db`, `projects.db`, `coordinator.db`, `coordinator.lock`, `<orca|herdr|rex>.db`, and `<slack|telegram|discord>.db`. These stores enforce `0600` file mode checks via `lstatSync`, `STRICT` table and `user_version` checks, per-row SHA-256 `integrity` digests in [project-notes.ts](../../packages/storage/src/project-notes.ts#L238-L262) and [terminal-store.ts](../../packages/runtimes/src/terminal-store.ts#L55-L82), and full conversation-tree decoding in `Ledger.conversation` inside [sqlite-ledger.ts](../../packages/storage/src/sqlite-ledger.ts#L296-L336). Worse, a `Ledger` row is only half of a turn: runtimes verify `receipts.message_id` against Paseo's `clientMessageId` timeline in [paseo-runtime.ts](../../packages/runtimes/src/paseo-runtime.ts#L89-L92) or terminal `turns.message` history in [terminal-runtime.ts](../../packages/runtimes/src/terminal-runtime.ts#L280-L296). Any external process writing directly to SQLite will freeze conversations with `blocked` exit code `4` or break session continuation.

---

## 2. Can we open a Messenger SDK? What `packages/channels` reveals

### 2.1 Why Vercel's `chat` SDK is not a drop-in Messenger SDK for GetTomo

`@gettomo/channels` declares `chat@4.49.0` and `@chat-adapter/slack@4.49.0` in [packages/channels/package.json](../../packages/channels/package.json#L16-L20). Inspecting both the installed `node_modules` packages and `packages/channels/src/` shows that GetTomo **never instantiates `new Chat(...)` and never calls Chat SDK's `Adapter` methods**. It uses `chat` in only two places: `defaultEmojiResolver` in [turn-ux.ts](../../packages/channels/src/turn-ux.ts#L8) and subclassing `SlackAdapter` in [socket.ts](../../packages/channels/src/socket.ts#L154).

Asking third-party developers to write a Chat SDK `Adapter` would fail for two structural reasons:

1. **GetTomo runs behind local NAT without inbound webhooks.** Chat SDK's `Adapter` interface in `node_modules/chat/dist/types-BGEAJbuu.d.ts:986` requires `handleWebhook(request: Request, options?: WebhookOptions): Promise<Response>`. Chat SDK's official `@chat-adapter/telegram` and `@chat-adapter/discord` packages in `@chat-adapter/catalog` are built around inbound HTTP webhooks and webhook secrets. Because GetTomo runs as a local daemon on a developer workstation with no public HTTPS endpoint, see [docs/slack.md](../slack.md#L3), Slack works through `@chat-adapter/slack` only because Slack supports outbound Socket Mode WebSockets. GetTomo had to bypass `@chat-adapter/telegram` and `@chat-adapter/discord` altogether, writing outbound `getUpdates` long-polling in [bots.ts](../../packages/channels/src/bots.ts#L803-L856) and a 147-line outbound Discord Gateway v10 WebSocket client in [gateway.ts](../../packages/channels/src/gateway.ts#L5-L147) using unprivileged intents `512 | 4096`.
2. **Chat SDK acknowledges events before durable persistence.** In `@chat-adapter/slack/dist/index.js:4200-4259`, `SlackAdapter.prototype.routeSocketEvent` calls `await ack()` immediately before validating the workspace, checking the sender, or persisting the request. `SlackSocket` in [socket.ts](../../packages/channels/src/socket.ts#L152-L153) and [socket.ts](../../packages/channels/src/socket.ts#L251-L271) replaces `routeSocketEvent` completely so that:
   - Owner identity, bot authorization, and non-Slack-Connect checks run first.
   - `pair <CODE>` DMs return **without** calling `ack()`, allowing Socket Mode to deliver the frame to the interactive `gettomo slack setup` listener in [discover.ts](../../packages/channels/src/discover.ts#L398-L458).
   - Valid prompts and interactive button clicks commit to `slack.db` in an `IMMEDIATE` transaction *before* `await ack()` fires.

### 2.2 What `packages/channels` already unified

Despite having two worker entry points, `startSlack` in [worker.ts](../../packages/channels/src/worker.ts#L352) and `startBot` in [bots.ts](../../packages/channels/src/bots.ts#L1098), GetTomo has already converged most channel logic onto shared modules:

- **One turn queue and state machine** in [bridge.ts](../../packages/channels/src/bridge.ts#L169-L2123): `enqueue`, `drain`, `drainInstant`, `announceStall`, `syncChecklistCard`, and `finalizeStop` already drive Slack, Telegram, and Discord through the `Transport` interface defined in [socket.ts](../../packages/channels/src/socket.ts#L89-L150) and implemented for Telegram and Discord by `output(...)` in [bots.ts](../../packages/channels/src/bots.ts#L890-L1096).
- **One Turn UX engine** in [turn-ux.ts](../../packages/channels/src/turn-ux.ts#L1-L392): phase reactions, mention stripping outside code spans, `sanitizeThreadContext` capped at 20 messages and 8,192 UTF-8 bytes, `renderChecklist`, `STOP_ACTION_ID`, and `sharedTurnAnswer`.
- **One command, pairing, control, and formatting layer** across [commands.ts](../../packages/channels/src/commands.ts), [control.ts](../../packages/channels/src/control.ts), [chat-access.ts](../../packages/channels/src/chat-access.ts), [pairing-code.ts](../../packages/channels/src/pairing-code.ts), and [format.ts](../../packages/channels/src/format.ts).
- **One lock-gated daemon seam.** Because adapters cannot import each other under [scripts/architecture.ts](../../scripts/architecture.ts#L59-L63), [coordinator.ts](../../packages/daemon/src/coordinator.ts#L272-L278) defines `StartChannels` and invokes it only after acquiring `coordinator.lock`, see [coordinator.ts](../../packages/daemon/src/coordinator.ts#L297-L346). [apps/cli/src/cli.ts](../../apps/cli/src/cli.ts#L448-L458) wires the channel workers into `startChannels`.

### 2.3 What is still hardcoded or coupled inside `packages/channels`

To open a Messenger SDK cleanly, four internal couplings in `packages/channels` would need untangling:

1. **Closed network union.** `Network = "slack" | "telegram" | "discord"` is a closed TypeScript union in [state.ts](../../packages/channels/src/state.ts#L807) and `TurnNetwork` in [turn-ux.ts](../../packages/channels/src/turn-ux.ts#L11), with per-network branches in `formatChat`, `CHECKLIST_BUDGET`, `commands.ts` where `runs = s.network === "slack"` at line 173, and `config.ts`. These branches are really capability flags: `markdownFlavor`, `checklistBudget`, `maxMessageChars`, `supportsGroupShare`, `supportsRunControls`, `supportsToolApprovals`, and `supportsDedicatedGroupThreads`.
2. **Duplicated worker loops.** `startSlack` in [worker.ts](../../packages/channels/src/worker.ts#L352-L507) and `botWorker` in [bots.ts](../../packages/channels/src/bots.ts#L1432-L1734) duplicate the 400ms SQLite poll loop, heartbeat writes, daily briefing trigger, and stall announcement sweep.
3. **Discord-specific columns in the shared schema.** [state.ts](../../packages/channels/src/state.ts#L918-L991) embeds `discord_thread`, `discord_via`, `discord_ref`, `discord_dm`, `discord_intents`, and seven `discord_*` tables inside the shared `openStore` migration file, while [bridge.ts](../../packages/channels/src/bridge.ts#L1032-L1061) branches directly on Discord DM verification and `discord-turn.ts`.
4. **Closed request-ID prefix list in core.** [packages/core/src/model.ts](../../packages/core/src/model.ts#L392-L401) hardcodes `ADAPTER_REQUEST_PREFIXES`. Any third-party messenger namespace such as `bridge:<plugin>:` must be recognized there so `--reuse` routing skips bridge-owned sessions.

---

## 3. Non-negotiable invariants GetTomo must keep owning

Looking across [packages/channels/AGENTS.md](../../packages/channels/AGENTS.md), [bridge.ts](../../packages/channels/src/bridge.ts), and [service.ts](../../packages/core/src/service.ts), twelve safety and delivery rules protect a user's machine when chat messages trigger local coding agents. **A third-party messenger plugin should not be trusted to re-implement these rules itself.** GetTomo's host layer should enforce them around every plugin:

| Invariant | Current owner in code | Who must own it in an SDK |
| --- | --- | --- |
| Single human owner ID, rejecting bots, webhooks, edits, and forwards | `bridge.ts:258-269`, `bots.ts:127-143, 297-313` | Plugin reports sender metadata; GetTomo host rejects non-owner or non-human flags |
| Timing-safe `pair <CODE>` 1-on-1 DM verification during setup | `pairing-code.ts:7-29`, `discover.ts:398-558` | GetTomo host generates and checks the code; plugin only streams candidate DMs |
| Verified 1-on-1 owner DM and non-shared channel prechecks with tri-state `match \| non-match \| error` | `socket.ts:337-376`, `bot-api.ts:63-107`, `packages/channels/AGENTS.md` | Plugin implements `verifyOwnerDm` and `inspectChannel` returning tri-state results; GetTomo host enforces fail-closed deferral |
| Binding `revision` rotation on rebind, unbind, or share-results toggle | `state.ts:68-89`, `chat-access.ts:8-20`, `bridge.ts:832-975` | GetTomo host SQLite store `<bridge>.db` checks `revision` before dispatch and before each post chunk |
| `access: "read-only"` enforcement so chat can never enable `--edit` worktrees | `service.ts:532-560, 1496, 1516`, `cli.ts:1272` | Core and host hardcode `access: "read-only"` on all bridge dispatches |
| Deterministic `bridge:<id>:...` `requestId` excluded from `--reuse` | `bridge.ts:91-92`, `model.ts:392-401`, `directory.ts:103-108` | GetTomo host constructs `requestId`; core adds `"bridge:"` to `ADAPTER_REQUEST_PREFIXES` |
| Durable SQLite commit before transport `ack()` and `retired` tombstones across `disconnect` | `socket.ts:268-270`, `bots.ts:838-852`, `state.ts:1417-1439` | GetTomo host commits to SQLite first, then sends `ack` back to the plugin |
| Never double-post after ambiguous network errors; retry only proven pre-acceptance rejections such as `429` | `bridge.ts:569-578, 1122-1129, 1756-1791` | Plugin classifies outbound errors into `not_accepted` vs `ambiguous`; GetTomo host owns retry state |
| Strict `(pairing, channel, root)` reply chains and 20-message / 8 KB `sanitizeThreadContext` cap | `bridge.ts:340-375`, `turn-ux.ts:229-250` | GetTomo host owns thread routing and runs `sanitizeThreadContext` on raw replies |
| Throttled 1,500ms SHA-256-deduped live checklists and owner-only `friends_stop` cancellation | `bridge.ts:1366-1439, 1616-1713`, `turn-ux.ts:273-381` | GetTomo host renders checklist text and processes Stop; plugin renders native text or button |
| Owner-DM-only 10-minute tool approval cards with zero tool arguments and SHA-256 `fingerprint` verification | `approvals.ts:190-272`, `permissions.ts:7-61`, `paseo-runtime.ts:67-113` | GetTomo host + core own approval expiry and `fingerprint`; plugin only delivers two-button card |
| Redaction of `file:///` paths, embedded URL credentials, `friends-assignments` fences, and `MEMORY.md` | `format.ts:6-36`, `turn-ux.ts:285-286, 389`, `commands.ts:319-364` | GetTomo host formats and sanitizes all outbound strings before passing them to the plugin |

---

## 4. Architecture choice for a Messenger SDK: out-of-process stdio bridge vs in-process npm import

When opening GetTomo to third-party messengers, there are two ways to load external adapter code. Only one fits GetTomo's constraints.

### Option A: In-process dynamic `import()` of third-party npm packages

**Reject this option.**

1. **Violates `scripts/architecture.ts` and single-file bundling.** [scripts/architecture.ts](../../scripts/architecture.ts#L395-L400) rejects any non-literal `import()` or `require()` across all workspaces. Furthermore, `gettomo` ships as a single bundled `gettomo.js` file via `Bun.build`, see [scripts/package-cli.ts](../../scripts/package-cli.ts#L22-L39), where internal workspace modules are not resolvable as external npm imports at runtime.
2. **Collapses fault and memory isolation in the 24/7 daemon.** `gettomo daemon run` holds `coordinator.lock` for the entire home, see [packages/daemon/src/state.ts](../../packages/daemon/src/state.ts#L30-L42). An uncaught exception, blocked event loop, or SDK memory leak in a third-party chat library would take down the coordinator and every built-in channel worker, directly worsening the 116 MB idle RSS budget tracked in issue `#64`.
3. **Exposes in-memory tokens and SQLite handles.** `$GETTOMO_HOME/{slack,telegram,discord}.db` hold plaintext tokens for other paired networks, see [README.md](../../README.md#L83). Note that any local subprocess running under the same OS user account can still read `0600` files unless the user runs it under a separate account or OS sandbox, so process separation is not a kernel security boundary by itself. Even so, keeping third-party code out of the coordinator process prevents accidental token leaks, global monkey-patching, and direct mutation of `Ledger` or `coordinator.lock` handles, and makes optional OS sandboxing possible later.

### Option B: Out-of-process stdio JSON-RPC bridge hosted by `gettomo daemon`

**Recommend this option.**

Under this model, a third-party messenger adapter is a standalone executable or `npx` / `bunx` package registered in `config.yaml` and spawned by `startChannels` once `runCoordinator` acquires `coordinator.lock`.

- **GetTomo owns `<bridge-id>.db`, core dispatch, commands, checklists, formatting, and safety rules.**
- **The bridge process owns only wire authentication and outbound connectivity** to the external messenger, whether over WebSocket, long-polling, Matrix sync, WhatsApp Web socket, or a user-operated Cloudflare/Tailscale webhook relay.
- **Protocol shape over newline-delimited JSON-RPC 2.0 on stdio:**
  - **Startup handshake via `bridge.hello`.** The bridge declares `protocolVersion`, `id` such as `"matrix"`, `"whatsapp"`, or `"linear"`, `displayName`, paired `accountId` and `botUserId`, and capabilities: `maxMessageChars`, `supportsEdit`, `supportsReactions`, `supportsButtons`, `supportsThreads`, `supportsGroupShare`, and `markdownFlavor`.
  - **Inbound events from bridge to GetTomo via `bridge.ingest`.** The bridge sends normalized envelopes containing `kind: "message" | "command" | "stop_action" | "approval_action" | "pairing_dm"`, `eventId`, `channelId`, `isDirectCandidate`, `threadRootId`, `senderId`, `senderIsHuman`, `addressed`, `prefixAddressed`, `text`, and `timestamp`. GetTomo validates owner and revision, writes to `<bridge-id>.db` inside `BEGIN IMMEDIATE`, and only then replies `{ ack: true }` so the bridge can advance its offset or ACK its socket frame.
  - **Verification and outbound calls from GetTomo to bridge:**
    - `bridge.verifyOwnerDm({ ownerId, channelId }) -> "match" | "non-match" | "error"`
    - `bridge.inspectChannel({ channelId }) -> { status: "match" | "non-match" | "error", isSharedExternal?: boolean }`
    - `bridge.fetchThreadContext({ channelId, threadRootId, limit: 20 }) -> Array<{ authorId, isHuman, ts, text }>`
    - `bridge.post({ channelId, threadRootId?, text, stopActionId?, author?: { name, avatarUrl? } }) -> { status: "posted", messageId } | { status: "not_accepted", retryable: boolean } | { status: "ambiguous" }`
    - `bridge.edit({ channelId, messageId, text, stopActionId? })`
    - `bridge.react({ channelId, messageId, phase: "running" | "attention" | "done" | "stopped" | "blocked" })`
    - `bridge.sendApprovalCard({ ownerDmChannelId, cardId, title, expiresAt })`

An accompanying npm helper package, `@gettomo/messenger-sdk` or `@gettomo/sdk/messenger`, can wrap this stdio JSON-RPC loop in ~300 lines of zero-Effect TypeScript around `defineMessengerBridge({ ... })` with zero dependency on private `@gettomo/*` internals.

---

## 5. Recommended staged design for third-party access

Rather than building everything at once, align third-party access with the milestones already tracked in [README.md](../../README.md#L89-L99):

### Stage 1: External agents and tools via `gettomo mcp` in `v0.4.0`, issue `#49`

For third parties that want to **use GetTomo's system**, including personal agents like OpenClaw, Muse, Claude Code, Codex, or custom chat bots that already own their chat connection:

- Ship `gettomo mcp` speaking standard MCP JSON-RPC over stdio in `apps/cli`.
- Reuse `panel.ts` redaction rules: `sanitizePanelError`, no `MEMORY.md` leaks, no raw paths, `mcp:<requestId>` added to `ADAPTER_REQUEST_PREFIXES`, and `access: "read-only"` enforced in core.
- Close the four functional gaps in `panel`: add session follow-ups via `Friends.resume` with a prompt, `Friends.suggest` and `Friends.route`, read-only `Runs` queue inspection, and `Friends.readThread` without requiring the caller to scrape CLI stdout.
- Enforce issue `#50`'s **single lead voice rule**: when an external agent drives GetTomo via `gettomo mcp`, it dispatches directly to specialist teammates such as `max`, `luna`, or `qa`, or reads existing threads without double-wrapping prompts through leader `alex` unless it explicitly targets `@team`.
- **Note for simple third-party bots.** Many developers asking for a "messenger SDK" actually just want their existing Telegram, WhatsApp, Linear, or Slack bot to delegate coding tasks to local sessions. With `gettomo mcp`, their existing bot becomes an MCP client in an afternoon without GetTomo needing to manage their bot token at all.

### Stage 2: Internal channel unification and stdio `MessengerBridge` host between `v0.4.0` and `v1.0.0`

For third parties that want **full GetTomo Headquarters behavior** inside another messenger, including owner pairing, `@team` live checklists, Stop buttons, `/tomo` commands, stall notifications, and daily briefings:

1. Refactor `packages/channels` to replace `Network = "slack" | "telegram" | "discord"` switches with a declarative `ChannelCapabilities` record and merge the duplicated poll loops in `worker.ts` and `bots.ts`.
2. Add `"bridge:"` to `ADAPTER_REQUEST_PREFIXES` in [packages/core/src/model.ts](../../packages/core/src/model.ts#L392-L401).
3. Add a stdio JSON-RPC bridge host in `packages/channels` wired through `startChannels` in `apps/cli/src/cli.ts`, plus `gettomo bridge connect <id> --command ...` pairing flow reusing `pairing-code.ts`.
4. Extract a conformance test harness from `packages/channels/test/` that tests durable-before-ack, owner DM spoofing rejection, binding revision rotation, ambiguous post non-duplication, and `friends_stop` cancellation against any stdio bridge executable.

### Stage 3: Public `@gettomo/sdk` in `v1.0.0`, issue `#54`

- Carve out a public workspace by updating [scripts/architecture.ts](../../scripts/architecture.ts#L356) and [scripts/verify-release.ts](../../scripts/verify-release.ts#L34-L75) with explicit negative tests in `tests/architecture/boundaries.test.ts`, exporting zero Effect types:
  - **Client API.** Typed wrapper around GetTomo's versioned local JSON-RPC and event stream for dispatching tasks, following turn and blocker events, and managing profiles.
  - **Messenger Bridge helper.** Typed `defineMessengerBridge(...)` SDK and conformance test runner for third-party headquarters plugins.
- Keep SQLite files strictly private to GetTomo's storage and daemon adapters, especially so post-`v1.0.0` storage or Rust watcher sidecar work from issue `#64` never breaks external SDK consumers.

---

## 6. Can an SDK replace CLI input directly?

Yes. In [apps/cli/src/cli.ts](../../apps/cli/src/cli.ts#L154-L224) and [apps/cli/src/cli.ts](../../apps/cli/src/cli.ts#L422-L427), the CLI itself is already a thin flag parser and text formatter around `makeContext(...)` and `Effect.runPromise(...)`. Every CLI input such as `ask`, `resume`, `route`, `suggest`, `tasks`, `notes`, or `run add` calls typed methods on `Friends`, `Runs`, and `Notes` in [packages/core/src/service.ts](../../packages/core/src/service.ts) and returns plain data objects like `TurnReport`.

However, three implementation constraints decide **how** `@gettomo/sdk` should execute under the hood instead of spawning one CLI process per command:

1. **`bun:sqlite` blocks direct in-process imports on Node.js.** [sqlite-ledger.ts](../../packages/storage/src/sqlite-ledger.ts#L1), `run-queue.ts`, `project-notes.ts`, `terminal-store.ts`, `packages/daemon/src/state.ts`, and [packages/channels/src/state.ts](../../packages/channels/src/state.ts#L1) all import `Database` from `"bun:sqlite"`. An in-process SDK that directly bundles `@gettomo/storage` runs only on Bun; importing it inside a Node.js app, Electron app, or VS Code extension fails immediately unless storage is abstracted across `node:sqlite` or moved behind a local RPC boundary.
2. **Terminal runtimes still need the `gettomo` worker entry point.** `makePaseoRuntime` speaks pure WebSocket to `ws://127.0.0.1:6767/ws`, whereas `makeTerminalRuntime` for Orca, Herdr, and Rex requires `entry` pointing to the `gettomo` executable so terminal panes can run `gettomo __terminal-worker <ticket>`, see [main.ts](../../apps/cli/src/main.ts#L58-L60) and [cli.ts](../../apps/cli/src/cli.ts#L186-L194).
3. **CLI input has two trust levels.** Direct CLI flags allow `--edit` worktrees and `MEMORY.md` reads, whereas headless callers like [panel.ts](../../apps/cli/src/panel.ts#L147-L320) force `access: "read-only"`, prefix `requestId` to prevent `--reuse` collisions, and redact paths and errors.

### Recommended `@gettomo/sdk` execution model

Give callers a single zero-Effect, Promise-based TypeScript API such as `tomo.ask({ target, prompt, requestId })`, `tomo.resume({ taskId, prompt })`, `tomo.readThread(taskId)`, and `tomo.subscribeEvents(...)`, backed by one persistent local JSON-RPC stdio session, `gettomo rpc`, rather than spawning a fresh CLI process per call:

- **Works in Node.js, Bun, Deno, and Electron** because only the background `gettomo rpc` worker loads `bun:sqlite`.
- **Eliminates per-command CLI startup cost** by keeping one SQLite handle and one Paseo WebSocket connection warm across calls.
- **Supports real-time event streaming** for checklist updates, turn completion, stalls, and tool-approval prompts, which one-shot CLI calls cannot push.
- **Supports all four runtimes** including Orca, Herdr, and Rex `__terminal-worker` handoffs without leaking internal Effect or SQLite types.
- **Optional Bun fast path:** For pure-Bun callers that want zero child processes against Paseo, the same TypeScript `TomoClient` interface can also wrap `makeContext` in-process after [scripts/architecture.ts](../../scripts/architecture.ts#L356) opens the public `@gettomo/sdk` workspace in `v1.0.0`.

---

## 7. Primary-source reference comparison for stdio JSON-RPC SDKs

Inspected on disk:
- `@getpaseo/client@0.22.1` in `node_modules/.bun/@getpaseo+client@0.22.1/node_modules/@getpaseo/client/dist/{index.d.ts,index.js,daemon-client-core.js,daemon-connection-error.js}` and `@getpaseo/protocol@0.22.1` `dist/provider-line-reader.js`
- `@modelcontextprotocol/server@2.2.0` `dist/stdio.mjs`
- `@earendil-works/pi-coding-agent` `dist/modes/rpc/{rpc-client.js,jsonl.js,rpc-mode.js}`

Hosting assumptions rejected for GetTomo:
- Paseo's `DaemonClient` targets a shared network WebSocket daemon with reconnect backoff, `hello` auth handshakes, relay E2EE, and ping/pong heartbeats. Because `gettomo rpc` is a 1-on-1 anonymous OS stdio child process inheriting the caller's local UID, it needs zero auth handshake, zero heartbeats, and zero silent auto-respawn on child exit.

Two sub-30-line patterns worth adopting:
1. **Strict `\n` + `StringDecoder("utf8")` framer (`jsonl.js:18-48`, `provider-line-reader.js:43-106`).** Avoids `node:readline`, which splits lines on `U+2028` and `U+2029` even when they appear validly inside JSON strings, and prevents multi-byte UTF-8 corruption across pipe chunks while enforcing the 1 MiB byte cap before buffering.
2. **`[Symbol.asyncDispose]()` + `'drain'`-aware `stdout` write (`@getpaseo/client/dist/index.js:113-128`, `stdio.mjs:101-130`).** Lets Node 20+ and Bun callers write `await using tomo = createTomoClient({ cwd })` and ensures large `ThreadView` JSON lines respect pipe backpressure and `EPIPE`.

---

## Primary sources cited

- Repository architecture and boundaries: [AGENTS.md](../../AGENTS.md), [GLOSSARY.md](../../GLOSSARY.md), [README.md](../../README.md#L72-L99), [docs/architecture.md](../architecture.md), [scripts/architecture.ts](../../scripts/architecture.ts#L49-L465), [scripts/package-cli.ts](../../scripts/package-cli.ts#L22-L153), [scripts/verify-release.ts](../../scripts/verify-release.ts#L34-L75)
- Core ports, errors, permissions, and dispatch: [packages/core/src/adapter.ts](../../packages/core/src/adapter.ts), [packages/core/src/errors.ts](../../packages/core/src/errors.ts#L6-L48), [packages/core/src/model.ts](../../packages/core/src/model.ts#L176-L402), [packages/core/src/ports.ts](../../packages/core/src/ports.ts#L36-L383), [packages/core/src/permissions.ts](../../packages/core/src/permissions.ts#L7-L61), [packages/core/src/directory.ts](../../packages/core/src/directory.ts#L102-L108), [packages/core/src/service.ts](../../packages/core/src/service.ts#L500-L2065)
- Storage and daemon locks: [packages/storage/src/sqlite-ledger.ts](../../packages/storage/src/sqlite-ledger.ts#L296-L622), [packages/storage/src/run-queue.ts](../../packages/storage/src/run-queue.ts#L116-L257), [packages/storage/src/project-notes.ts](../../packages/storage/src/project-notes.ts#L238-L419), [packages/runtimes/src/paseo-runtime.ts](../../packages/runtimes/src/paseo-runtime.ts#L52-L113), [packages/runtimes/src/terminal-runtime.ts](../../packages/runtimes/src/terminal-runtime.ts#L44-L296), [packages/runtimes/src/terminal-store.ts](../../packages/runtimes/src/terminal-store.ts#L33-L121), [packages/daemon/AGENTS.md](../../packages/daemon/AGENTS.md), [packages/daemon/src/state.ts](../../packages/daemon/src/state.ts#L30-L42), [packages/daemon/src/coordinator.ts](../../packages/daemon/src/coordinator.ts#L272-L449)
- CLI and headless panel: [apps/cli/src/args.ts](../../apps/cli/src/args.ts#L19-L22), [apps/cli/src/cli.ts](../../apps/cli/src/cli.ts#L234-L705), [apps/cli/src/panel.ts](../../apps/cli/src/panel.ts#L1-L414), [docs/agent-setup.md](../agent-setup.md)
- Channels and installed `chat@4.49.0` / `@chat-adapter/slack@4.49.0`: [packages/channels/AGENTS.md](../../packages/channels/AGENTS.md), [packages/channels/package.json](../../packages/channels/package.json), [packages/channels/src/index.ts](../../packages/channels/src/index.ts), [packages/channels/src/turn-ux.ts](../../packages/channels/src/turn-ux.ts), [packages/channels/src/socket.ts](../../packages/channels/src/socket.ts#L89-L597), [packages/channels/src/bridge.ts](../../packages/channels/src/bridge.ts#L91-L2123), [packages/channels/src/worker.ts](../../packages/channels/src/worker.ts#L45-L507), [packages/channels/src/bots.ts](../../packages/channels/src/bots.ts#L119-L1734), [packages/channels/src/gateway.ts](../../packages/channels/src/gateway.ts#L5-L147), [packages/channels/src/bot-api.ts](../../packages/channels/src/bot-api.ts#L31-L129), [packages/channels/src/state.ts](../../packages/channels/src/state.ts#L68-L1439), [packages/channels/src/approvals.ts](../../packages/channels/src/approvals.ts#L40-L272), [packages/channels/src/commands.ts](../../packages/channels/src/commands.ts#L30-L559), [packages/channels/src/control.ts](../../packages/channels/src/control.ts#L27-L350), [packages/channels/src/format.ts](../../packages/channels/src/format.ts#L6-L97), [docs/slack.md](../slack.md), [docs/bots.md](../bots.md), `node_modules/chat/dist/types-BGEAJbuu.d.ts:859-1155`, `node_modules/@chat-adapter/slack/dist/index.js:4200-4259`, `node_modules/@chat-adapter/catalog/dist/index.js:856-900, 1904-1934`
- GitHub roadmap issues in `0xroylee/gettomo`: `#23`, `#49`, `#50`, `#54`, `#64`
