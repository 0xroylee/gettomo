# @gettomo/channels agent guide

## Module owners

| Area | Owner |
| --- | --- |
| `<network>.db` SQLite store, binding revisions, and schema migrations | `src/state.ts`, `src/state-migrations.ts`, `src/state-types.ts` |
| Shared turn queue, drain loop, stall announcements, Stop handling, checklist sync | `src/bridge.ts`, `src/bridge-ingress.ts`, `src/bridge-checklist.ts` |
| Shared phase reactions, mention scanning, 20-message / 8 KB thread context cap, checklist text | `src/turn-ux.ts` |
| Slack Socket Mode worker, pre-ACK envelope filter, tool approval cards, app manifest | `src/worker.ts`, `src/socket.ts`, `src/approvals.ts`, `src/slack-manifest.ts` |
| Telegram `getUpdates` and Discord Gateway v10 workers, ingress, outbound REST, evidence | `src/bots.ts`, `src/bot-ingress.ts`, `src/bot-output.ts`, `src/bot-api.ts`, `src/gateway.ts`, `src/discord-turn.ts`, `src/discord-evidence.ts` |
| Chat commands, admin controls, access checks, pairing codes, setup discovery, formatting, avatars | `src/commands.ts`, `src/control.ts`, `src/chat-access.ts`, `src/pairing-code.ts`, `src/discover.ts`, `src/config.ts`, `src/format.ts`, `src/avatars.ts` |
| Paired plugin DMs, Slack Home and button routing | `src/plugin-dm.ts` |
| Activity Center cards, pagination, and callback tokens | `src/activity-control.ts` |
| Command coverage matrix and unit tests | `test/channel-test-plan.ts`, `test/discord-safety.test.ts`, `test/slack-thread.test.ts`, `test/dm-continuation.test.ts`, `test/turn-ux.test.ts`, `test/control.test.ts` |

## Invariants

1. **Node bundle target.** `packages/channels` builds with `--target=node`. Use `node:*`, `fetch`, `WebSocket`, and `AbortSignal` in `src/`; keep `Bun.*` globals out of `src/`.
2. **Shared Turn UX.** `src/turn-ux.ts` owns status reactions (`TURN_REACTION`), mention scanning, prior-context limits and checklist text for Slack, Discord and Telegram. Change turn behavior there; keep `socket.ts` and `bots.ts` as wire adapters.
3. **Sibling ingress parity.** Apply authorization and routing rules across every active surface: Slack `events_api` DMs, channel mentions, and `slash_commands`; Discord Gateway DMs, guild text channels, threads, and `INTERACTION_CREATE` contexts `0`, `1`, and `2`; Telegram private chats and groups; and secondary Discord Friend bots (`p.friend !== undefined`).
4. **Verified destinations and tri-state lookups.** Require human owner identity (`!bot && !system`), verified 1-on-1 bot DM IDs for prompt dispatches and state-changing controls (`ownerDmChannel` on Slack, `dmChannel` on Discord; ephemeral read-only built-in views keep their existing fast path), non-shared Slack workspace channels (`!is_ext_shared && !is_shared`), and REST-verified Discord guild text channels (`type === 0` with matching `guild_id`, including user-installed interactions). Return tri-state lookup results (`match`, `non-match`, `error`) so HTTP 4xx/5xx or network failures report connection/permission errors rather than wrong-channel-type messages.
5. **Thread isolation and command namespaces.** Route replies inside active threads (`thread_ts`, Discord threads or `message_reference`, Telegram `reply_to_message`) through `enqueue()` rather than top-level command handlers. Keep user-definable `commands.yaml` slash names unshadowed by placing built-in slash subcommands under reserved `/tomo`.
6. **Formatting, ordering, and forensic preservation.** Pass pre-formatted Slack strings with `formatted = true` whenever output intentionally includes `<@U...>` or `<#C...>` tokens so `formatChat` does not HTML-escape them, and avoid inner sub-deadline timeouts inside already-ACKed or deferred Slack handlers. Serialize concurrent async mutations in arrival order, verify pairing and binding `revision` inside `BEGIN IMMEDIATE` transactions, never record Discord `replies` rows without a `messages` root, and leave unreadable SQLite or YAML records untouched without echoing corrupted values.
7. **Command matrix parity.** Update `test/channel-test-plan.ts` whenever `CHANNEL_COMMANDS` in `src/config.ts` gains or changes a subcommand or flag, and check fast with `bun run test:channels:plan`.
