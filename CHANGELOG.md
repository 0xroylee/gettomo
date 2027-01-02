# Changelog

## [Unreleased]

## [0.7.0] - 2027-01-02

### Added

- [Six case studies](https://github.com/0xroylee/gettomo/blob/v0.7.0/docs/case-studies.md) show how to recover a lost request, hand off work between runtimes, find a published PR, continue an Alma chat, watch checks in Slack and check tasks from a phone.
- [Send Monitor results to a webhook](https://github.com/0xroylee/gettomo/blob/v0.7.0/docs/monitors.md#send-results-to-a-webhook) with the local Chat bridge, even without Slack or Discord pairing.
- Official TypeScript MCP SDK 1.x clients previously could not read GetTomo tool errors. [Read the code and remedy](https://github.com/0xroylee/gettomo/blob/v0.7.0/docs/mcp.md#read-a-result) in the first text block. **Tool errors no longer include `structuredContent.error`.** Check `isError` and read the first text block. Most errors use `<code>: <message>`. A removed Orca configuration returns migration instructions without a code. Successful calls keep their structured results. An `uncertain` error includes the task ID for `collect` when the MCP server recorded its own unconfirmed dispatch in this working directory and omits it otherwise.
- MCP dispatch and collection now wait 45 seconds by default so the server can reply before common 60-second client timeouts. The RPC and GetTomo SDK defaults remain 60 seconds.
- [Watch checks in Slack](https://github.com/0xroylee/gettomo/blob/v0.7.0/docs/slack.md#monitors-in-slack) with one updating thread reply. Final results return to the owner DM; channel results stay in the thread. Use DM commands to list or stop monitors.
- [Ask a team leader to watch a deployment or check](https://github.com/0xroylee/gettomo/blob/v0.7.0/docs/monitors.md#ask-a-team-leader). Terminal and Slack answers include current outcomes. CLI JSON adds an optional `monitors` array to team turn reports. Leaders see active and recently ended monitors on each new coordinator prompt.
- [Monitor GitHub runs, PR checks, deployments or owner scripts](https://github.com/0xroylee/gettomo/blob/v0.7.0/docs/monitors.md) with the local bridge and inspect or stop checks with `gettomo monitor`.
- [Find an earlier session](https://github.com/0xroylee/gettomo/blob/v0.7.0/docs/sessions.md#recover-an-earlier-topic) by its original goal after several generic follow-ups. The live directory shows the goal and latest objective for eligible local sessions. `ask --reuse` and routing can now match earlier objectives when recent topics do not match. Topic matching uses no model calls.
- When [memory or project notes](https://github.com/0xroylee/gettomo/blob/v0.7.0/docs/configuration.md#limit-the-context-in-a-new-session) exceed the prompt budget, GetTomo prefers relevant whole entries and skips oversized ones. The originals stay intact.
- [Preview and approve memory cleanup](https://github.com/0xroylee/gettomo/blob/v0.7.0/docs/configuration.md#clean-up-teammate-memory) with `gettomo memory compact <teammate>`. Add `--before YYYY-MM-DD` to include older dated entries. Previews leave `MEMORY.md` unchanged. Apply only with the printed `--approve` code.
- Run a read-only teammate in a native [Alma](https://github.com/0xroylee/gettomo/blob/v0.7.0/docs/alma.md) chat with `gettomo setup --runtime alma`. Paseo remains the default.
- [Compare teammates](https://github.com/0xroylee/gettomo/blob/v0.7.0/docs/bench.md) on one request with `gettomo bench "Review this change" --friends max,alex` and review suggested profile changes from local task history with `gettomo optimize`. Each bench turn can incur provider charges.
- [Let team workers edit](https://github.com/0xroylee/gettomo/blob/v0.7.0/docs/groups.md#let-team-workers-edit) in separate worktrees with `gettomo ask @team "…" --edit-workers`. Repeat `--edit-workers` when you collect the leader task with `resume`. Set [Paseo modes](https://github.com/0xroylee/gettomo/blob/v0.7.0/docs/configuration.md#local-paseo-edit-permissions) for new editable sessions with `paseoEditModes`.

### Fixed

- Concurrent SDK retries of the same team run could report “Session no longer visible in this workspace” while a worker was starting. The CLI now checks the workspace again when the new session appears during inspection.
- `gettomo resume` no longer says “already delivered” for a task the runtime never received; it shows `(not delivered)`. A task that returns to running after a permission pause clears its old error in CLI and SDK reports.
- Repeated `gettomo task <id> --handoff` exports keep a reviewed JSON brief intact instead of dropping parts of its goal.
- CLI help warns that switching clients with the same request key can send a second request. The CLI directs users of SDK-owned threads to `tomo.agents.history(id)` and checks the host and, when recorded, the runtime before session recovery. SDK 0.3.2 keeps its existing error messages.

### Changed

- **Breaking change in 0.7.0** — The [MCP server](https://github.com/0xroylee/gettomo/blob/v0.7.0/docs/mcp.md) and [Discord](https://github.com/0xroylee/gettomo/blob/v0.7.0/docs/bots.md#discord) are experimental and off by default. Existing Discord pairings and plugin bindings stay on disk.

**Upgrade note for Discord owners and MCP clients** — Stop the old bridge before upgrading. Set `GETTOMO_EXPERIMENTAL=discord` for Discord commands and restart the bridge with that setting in the original project directory. Set `GETTOMO_EXPERIMENTAL=mcp` in your MCP client's server environment and restart the server. Use `GETTOMO_EXPERIMENTAL=mcp,discord` for a shared environment.

### Removed

- **Breaking change in 0.7.0** — GetTomo no longer supports the Orca runtime. Vercel Factory runs on local Paseo only. Team Manager no longer scans Orca.
- **Breaking change in 0.7.0** — Telegram is no longer supported as a chat headquarters.

### Upgrade

- **Back up the whole GetTomo home before upgrading.** If you use Orca, collect running tasks, publish pending edits and finish or cancel queued runs and Factory tasks first. Run `gettomo bridge stop` in the original project directory, close other GetTomo processes and back up the entire home, including SQLite sidecars.
- **Rollback compatibility.** CLI 0.6.0 cannot read a Slack database that 0.7.0 has opened, a `config.yaml` with `paseoEditModes` or a saved Alma runtime. On CLI 0.6.0, `gettomo plugin list` also fails if the home contains an updated installation record for either Team Manager 0.2.0 or Vercel Factory 0.3.0. To [roll back](https://github.com/0xroylee/gettomo/blob/v0.7.0/docs/release.md#upgrade-and-roll-back), keep the upgraded home and restore the complete pre-upgrade backup into a separate directory.
- Install `gettomo@0.7.0`. SDK 0.3.2 stays compatible with the CLI. The SDK guard against sending an independent request into an occupied implicit thread needs a later SDK release.
- **Upgrade note for Orca users.** After upgrading, clear any Orca override in `GETTOMO_RUNTIME` or `FRIENDS_RUNTIME` and choose another runtime with `gettomo setup` (for example, `gettomo setup --runtime paseo`). A saved Orca default blocks even read-only commands such as `gettomo tasks` until setup saves a supported runtime or you override the default. Existing tasks remain readable, but you cannot continue them on another host. GetTomo leaves `orca.db` and queued Orca runs in place.
- **Request IDs.** `gettomo run add` now reserves the `sdk:` prefix for SDK runs; existing IDs still replay exactly on the original supported runtime and host. GetTomo treats `bench:` request IDs as benchmark requests, so do not use that prefix for your own asks.
- **Factory and Team Manager users, including Paseo-only users.** Run `gettomo plugin list`. CLI 0.7.0 blocks Factory 0.1.x and 0.2.x and Team Manager 0.1.0. [Upgrade Factory](https://github.com/0xroylee/gettomo/blob/v0.7.0/plugins/vercel-factory/README.md#install-with-gettomo) to 0.3.x and [replace and re-enable Team Manager](https://github.com/0xroylee/gettomo/blob/v0.7.0/plugins/team-manager/README.md#build-from-a-checkout) 0.2.0 before restarting the bridge. Until those packages are on npm, build them from a checkout.
- **Upgrade note for paired Telegram owners.** Before upgrading, run `gettomo bridge stop` in the original project directory. Otherwise the old bridge keeps polling Telegram. After upgrading, run `gettomo slack setup` to pair Slack, then `gettomo bridge start` in the same directory. GetTomo ignores existing Telegram settings and leaves the local `telegram.db` and its sidecars in place. You can delete those files by hand when you no longer need them.

## [0.6.0] - 2026-12-30

### Added

- Install one of three bundled skills with `gettomo skill install investigation`, `gettomo skill install diff-review` or `gettomo skill install verification`. The installer works offline without a checkout and preserves local edits. [Allow a skill in a teammate’s profile](https://github.com/0xroylee/gettomo/blob/v0.6.0/docs/teammate-skills.md) and choose it explicitly with `gettomo ask <teammate> --skill <name> "<request>"`.
- Use `gettomo task <id> --handoff` to [export a compact task brief](https://github.com/0xroylee/gettomo/blob/v0.6.0/docs/configuration.md#carry-context-to-a-new-session). Review the text before sharing. A handoff grants no permissions.
- Team prompts now limit prerequisite and final-report evidence with `promptContextChars`. Read the full local results with `gettomo task <id>`.

### Upgrade

- Install `gettomo@0.6.0`. SDK 0.3.2 stays compatible. Before [rolling back](https://github.com/0xroylee/gettomo/blob/v0.6.0/docs/release.md#upgrade-and-roll-back) to an older CLI, back up your home and remove the optional `skills` key from bound teammate profiles.

## [0.5.6] - 2026-12-30

### Added

- With SDK 0.3.2 and CLI 0.5.6, use `await tomo.runs.list()` to find a team run after restarting an app. The list shows IDs, teams, retry keys and statuses for visible SDK runs without advancing them. See [Recover after an interruption](https://github.com/0xroylee/gettomo/blob/v0.5.6/docs/sdk.md#recover-after-an-interruption).

### Fixed

- On first interactive setup, pressing Enter selects a detected runtime when no preference is set. If none is detected, Enter exits with setup instructions. Existing preferences and manual choices still work.
- `gettomo plugin install vercel-factory` refuses to downgrade an installed worker when a registry or checkout offers an older version. Explicit local installation with `--from` remains available for intentional rollbacks.

### Upgrade

- Install `gettomo@0.5.6` and `@gettomo/sdk@0.3.2` together to use run discovery. Existing SDK 0.3.1 callers can keep using their current methods. Run `gettomo plugin install vercel-factory` in your Factory home to update to 0.2.0 and check the version with `gettomo plugin list`.

## [0.5.5] - 2026-12-30

### Added

- In the Slack owner DM, send `/tomo prs owner/repo`, allow the review and select **Test evidence** for a PR. GitHub Review 0.1.1 links to individual steps in a recent Actions run and flags stale bases, mismatched merge parents and unverified checkouts. The view never runs code or suppresses tests.

### Fixed

- The review summary now shows counts such as **3 passed, 2 skipped** when completed checks include skips. Skipped checks do not count as passes.

### Upgrade

- Upgrade the CLI to 0.5.5 first. Existing GitHub Review 0.1.0 installations still work. To use the new card, replace the plugin and enable it again in the same GetTomo home. See the [upgrade instructions](https://github.com/0xroylee/gettomo/blob/v0.5.5/plugins/github-review/README.md#upgrade-an-existing-installation) for the verified archive and rollback steps.

## [0.5.4] - 2026-12-30

### Added

- Limit private memory, project notes and earlier chat replies in new sessions with `promptContextChars` in `config.yaml`. Each section defaults to 8,192 characters. GetTomo keeps recent complete entries and points to the original source when it omits context.

### Fixed

- Factory 0.2.0 rejects stale approval codes before reclaiming a Board task. If another change lands before publication, run `gettomo plugin run vercel-factory --resume <task>` without approval. The worker reuses clean edits, reruns checks and requests fresh independent review. Inspect the new preview before approving it. Conflicts preserve the original edits.
- If a PR may already exist, Factory checks for it first. An interrupted branch retry keeps the previous review and publication record until the replacement review succeeds.

### Upgrade

- Upgrade the CLI to 0.5.4 first, then run `gettomo plugin install vercel-factory` in your existing Factory home. Older CLIs stay on Factory 0.1.x. Before rolling back to CLI 0.5.3, remove `promptContextChars` if configured and restore the previous plugin and home backup.

## [0.5.3] - 2026-12-29

### Added

- Save `paseoCodexEditMode` in a private GetTomo home for new local Paseo Codex edit sessions. Choose `auto-review` to let Codex review requests. Omit the key to keep Paseo’s default. Existing sessions, independent reviewers and PR approval keep their current permissions.
- Use `gettomo plugin --help` to find setup and run examples for standalone Factory on Paseo and Orca.

### Fixed

- Factory 0.1.1 suggests `vb serve` when a local Board is unreachable. A permission pause identifies the original session and gives the commands to resume the Board task. A failed builder now directs you to preserve the worktree before assigning more work.
- When GetTomo cannot confirm which turn produced a reply, it directs you to inspect the original task and avoid resending the prompt.

### Upgrade

- Upgrade the CLI first. Run `gettomo plugin install vercel-factory` in your existing Factory home to update the worker. Before rolling back to CLI 0.5.2, remove `paseoCodexEditMode` from `config.yaml` if you added it. Older versions reject that key.

## [0.5.2] - 2026-12-29

### Added

- Run an assigned Vercel Board task on local Paseo or Orca with the optional Factory plugin 0.1.0. Use `gettomo plugin setup vercel-factory` to choose a checkout, checks, builder and independent reviewer. Inspect the tested change and proposed PR text before approving publication.
- Resume an interrupted Factory task with `gettomo plugin run vercel-factory --resume <task>`. GetTomo checks for an existing PR and returns its link to Board once. Creating a new PR still requires local approval.
- Set reply avatars through `tomo.agents.create` with SDK 0.3.1 and CLI 0.5.2. Omit the avatar to preserve the current choice or use `avatar.off` to restore the default.

### Fixed

- `gettomo plugin list` shows Factory as `standalone` so you can tell it runs without a chat connection.
- Discord now registers `/new` in verified owner DMs. Use it alone to reset the next conversation or include a prompt to start immediately. A custom `new` command retains priority.

## [0.5.1] - 2026-12-28

### Added

- Install optional plugins with `gettomo plugin install <name>`. Each plugin stays disabled until you choose private chats and enable it.
- [Team Manager](https://github.com/0xroylee/gettomo/tree/v0.5.1/plugins/team-manager) 0.1.0 sends a daily plan at 09:00 Hong Kong time through your existing Slack, Telegram or Discord bot. Review priorities with `/tomo today` and choose which work to start.
- [GitHub Review](https://github.com/0xroylee/gettomo/tree/v0.5.1/plugins/github-review) 0.1.0 checks public pull requests after you approve a read-only review in a private Slack chat. Start with `/tomo prs owner/repo`.

### Fixed

- Review pending tool requests one at a time on the same Slack card. Each decision applies to one request. Expired or deleted cards no longer block new requests.
- Team Manager keeps previously reported blockers accessible without sending duplicate reminders when a Slack approval card changes.


## [0.5.0] - 2026-12-27

### Added

- Define persistent teams from TypeScript and give their leader one goal. Inspect, resume and cancel SDK runs using the CLI queue. See the [SDK guide](https://github.com/0xroylee/gettomo/blob/v0.5.0/docs/sdk.md).

### Changed

- SDK 0.3 replaces the public client, Space factories and workflow combinators with `new GetTomo()`. It requires CLI 0.5.0 or later. Existing CLI commands and RPC methods remain available.

### Fixed

- Empty turn replies now display their actual state while work is pending or failed.

## [0.4.0] - 2026-12-27

Pair `gettomo@0.4.0` with `@gettomo/sdk@0.2.0` for the new [Space and workflow APIs](https://github.com/0xroylee/gettomo/blob/v0.4.0/docs/sdk.md). Existing `createTomoClient` callers can keep their current integrations.

### Added

- Define reusable Bots, run independent Threads in parallel, and resume individual operations after an app restart. Track progress with optional Goals and report permission blockers to the owner. (#54)
- Schedule a daily Slack briefing for one Space with `gettomo slack briefing 09:00 --space`.
- Added [private inbox cards](https://github.com/0xroylee/gettomo/blob/v0.4.0/docs/sessions.md#what-needs-you) to Slack, Telegram and Discord. The paired owner can inspect task details, collect an existing reply without starting team work, review recent worktree changes and prepare a revision request.
- Added [`gettomo mcp`](https://github.com/0xroylee/gettomo/blob/v0.4.0/docs/mcp.md) for personal agents to discover teammates, inspect sessions and team runs, dispatch read-only work, collect replies and preview delivery over stdio. (#49)
- Added structured MCP results, recovery guidance, a reusable [GetTomo skill](https://github.com/0xroylee/gettomo/blob/v0.4.0/skills/gettomo/SKILL.md) and an opt-in live Codex evaluation. MCP returns the original client request ID for safe retries and reports the whole team’s answer. (#49)
- Documented the [Focus-Shield design](https://github.com/0xroylee/gettomo/blob/v0.4.0/docs/focus-shield.md) for notifications, opt-in channel participation and a single round of peer review. (#50)

## [0.3.8] - 2026-12-25

### Added

- Added persistent `gettomo rpc [--host-id <id>]` stdio NDJSON JSON-RPC 2.0 worker (`catalog`, `ask`, `resume`, `thread`, `stop`) with single-workspace session visibility, SQLite workspace provenance, durable host pinning, deadline-bounded resets, and output redaction, alongside the zero-dependency `@gettomo/sdk` TypeScript client and messenger helpers for Node 20+ and Bun 1.4.4+. (#107)

### Changed

- Slimmed `@gettomo/daemon` to the local chat bridge listener (`gettomo bridge`, with `gettomo daemon` kept as a compatibility alias), removed scheduled job and stall-timer features that belong in runtimes, preserved cached live blockers across transient refresh failures, and updated `GLOSSARY.md` and docs to distinguish headquarters, chat bridge, teammates, models, and runtimes. (#104, #105)

## [0.3.7] - 2026-12-25

### Added

- Automatically continue the active DM conversation for normal unquoted follow-up messages on Telegram and Discord (primary and dedicated teammate bots), with explicit fresh-session commands (`new: <request>`, `/new`), standalone control commands and target overrides, and safe refusal without silent forking on stopped, blocked, or damaged turns. (#97)
- Shared core `Target` resolution and recorded `Plan` projections, plus indexed `friends.db` v2 task ledger migration with stored task origin, verified retry lineage, and byte-preserving refusal of foreign or unsupported database schemas. (#91)
- Added `@gettomo/platform` workspace sharing local SQLite setup/WAL/busy retry, Git execution with location env scrubbing, atomic private file writes, and `GETTOMO_*`/`FRIENDS_*` environment lookup across adapters and the CLI. (#96)

### Changed

- Introduced Headquarters terminology (`GLOSSARY.md`), refreshed the GetTomo demo and English/Chinese diagrams, and aligned README and topic docs while preserving `friends/` and `groups/` compatibility. (#83)
- Modularized `packages/core/src/service.ts` into focused domain modules (`roster`, `dispatch`, `plans`, `threads`, `service`), `packages/channels/src/{state,bridge,bots}.ts` into focused ingress/output/migration/checklist modules, and `apps/cli/src/cli.ts` into context and command-group modules without changing public exports or CLI behavior. (#98, #100, #101)

### Fixed

- Surface failed, unclaimed terminal handoffs in the originating workspace's default `gettomo panel --json` output with task ID and inspection hint, harden unclaimed handoff integrity, and clear entries once the same request succeeds on retry. (#89, #99)

## [0.3.6] - 2026-12-25

### Added

- Added optional `@winkfold/avatars` bot avatars and team-wide style selection via `avatarStyle` in `config.yaml`, `gettomo setup --avatar-style`, `gettomo create --avatar`, and `gettomo set <name> avatar winkfold[:<pack|pack/id>]`, while keeping built-in anime avatars as the default. (#93)
- Extended `test:discord:live` and `test:telegram:live` to verify Turn UX Stop button cards, terminal card edits clearing Stop controls, and `👀` phase reactions with soft fallback when reaction permissions are restricted. (#94)

### Changed

- Documented Discord and Telegram anywhere-mentions, target overrides, status reactions, live checklists with **Stop**, prior-message context, the `Add Reactions` permission for bots invited before 0.3.5, and the automatic `discord.db` and `telegram.db` upgrade in `docs/bots.md`. (#88)
- Upgraded GitHub Actions across `ci.yml`, `core-isolation.yml`, and `release-e2e.yml` to Node 24 releases and enforced minimum Node 24 action majors in architecture tests. (#92)

### Fixed

- Unified channel turn storage on `chat_turns` in `slack.db` v7, preserved stopped Slack thread reply links and checklist routing across upgrades and restarts, and preserved chat redaction in core prompts. (#90)

## [0.3.5] - 2026-12-25

### Added

- Unified channel Turn UX across Slack, Discord, and Telegram behind `packages/channels/src/turn-ux.ts`, including one `TURN_REACTION` map resolving Slack shortcodes, Discord Unicode emojis, and Telegram's 73-emoji `ReactionTypeEmoji` whitelist. (#85)
- Added anywhere-mention detection outside backtick code spans on Discord (primary and `--friend` bots) and outside backticks plus UTF-16 `code` and `pre` entities on Telegram, alongside prose-safe bound-channel target overrides (`max:`, `@engineering:`) and non-privileged prior human reply/thread context (`<= 20` messages, `<= 8 KB`, in memory only). (#85)
- Added live in-place edited checklist cards with red owner-only **Stop** buttons on Discord (`INTERACTION_CREATE` type `3` on primary and `--friend` bots) and Telegram (`callback_query` with `InaccessibleMessage` and expired-query handling), plus Discord parent-bound human guild thread summoning with type-21 starter unwrapping. (#85)

### Changed

- Defaulted channel `@group` turns to synthesized final answers across Slack, Discord, and Telegram, deferred Discord `"GetTomo task"` thread creation until `@group` target overrides resolve, added `ADD_REACTIONS` (`64`) to `DISCORD_PRIMARY_PERMISSIONS` with `275ms` reaction bucket spacing and empty-body header guards, and added atomic byte-preserving pre-migration validation for `discord.db` (`v13`) and `telegram.db` (`v6`). (#85)

## [0.3.4] - 2026-12-25

### Added

- Added Slack anywhere-mention detection outside backticks and mid-thread summoning (`conversations.replies` paginated history up to the newest 20 human messages within 8 KB as untrusted JSON background context, degrading to prompt-only on readback failure). (#81)
- Added bound-channel target overrides (`max:`, `@engineering:`) without misfiring on prose colons such as `TypeError: ...`, pinning the chosen target to the thread. (#81)
- Added `reactions:write` to `docs/slack-manifest.yaml` (with automatic `missing_scope` fallback) for `:eyes:` to `:white_check_mark:`, `:octagonal_sign:`, or `:warning:` status reactions on Slack channel prompts. (#81)
- Added live in-place Slack thread checklist cards with an owner-only **Stop** button that synchronously cancels queued follow-ups before ACK, cancels unsent group assignments, revokes or suppresses DM approvals and `#notify` alerts for stopped turns, and allows explicit `@GetTomo` re-summons in the same thread. (#81)
- Added an MIT `LICENSE` and refreshed `README.md` and `README.zh-CN.md`. (#80)

### Changed

- Defaulted Slack channel `@group` turns to synthesized final answers posted under the lead's Slack identity, verified channel privacy before runtime dispatch with retry on transient lookup failures and rebind checks after history readback, retried rate-limited terminal checklist edits without reposting answers, and added atomic pre-v6 validation to `slack.db` migration (`user_version = 6`). (#81)

## [0.3.3] - 2026-12-24

### Added

- Added Slack per-Friend avatars and display names via `chat:write.customize` in `docs/slack-manifest.yaml`, pinned `128x128` PNG defaults for `alex`, `max`, and `luna`, preset emoji fallbacks, `gettomo set <name> avatar <https-url|:emoji:|off>` in `friend.yaml`, and automatic plain `GetTomo` fallback on `missing_scope` for older Slack installs. (#78)
- Added two-word in-chat channel binding (`@GetTomo bind`, `/tomo bind`, `bind status`, `unbind`, and `channels`) across Slack, Discord, and Telegram with arrival-order serialization, private unbound channel hints, and shared replies by default on Slack and Discord while keeping Telegram status-only. (#78)
- Added automatic project-folder switching on `gettomo daemon start` with active `Project:` visibility in `daemon status` and DM `/whats-going-on`. (#78)
- Added one-time `pair <CODE>` live DM owner detection on Slack Socket Mode and Discord Gateway during guided `Step 1/4` to `Step 4/4` channel setup. (#78)
- Added Claude-style TTY formatting, `--color auto|always|never`, and the Dango terminal color theme with control-sequence sanitization. (#78)

### Changed

- Added plain-language descriptions across interactive setup prompts and DM default options, split Slack setup into three paths, and appended a one-line status-only completion hint with the final task ID on Slack channels with `share = 0`. (#78)

## [0.3.2] - 2026-12-23

### Added

- Added flexible `/` slash commands across Slack, Discord, and Telegram with five zero-token instant views, `whats-going-on`, `daily-review`, `team`, `tasks`, and `help`, plus optional `0600` `$GETTOMO_HOME/commands.yaml` overrides and custom read-only `$ARGUMENTS` prompt templates. (#75)
- Added automatic `/` command menu registration on Discord via Application Commands and Gateway `INTERACTION_CREATE` and on Telegram via `setMyCommands`, alongside Slack Socket Mode `slash_commands`, `/tomo <command>`, and updated `docs/slack-manifest.yaml` scopes. (#75)

### Changed

- Added case-insensitive `@name:` and `name:` DM addressing, automatic `@engineering` fallback when `dm` is unset, fuzzy `"Did you mean ...?"` target suggestions, and in-place live DM status updates with safe Slack `mrkdwn` formatting and clean relative `` `path:line` `` file references. (#75)
- Shortened the copyable AI onboarding prompt in `README.md` and `README.zh-CN.md` to a single-line version-pinned pointer. (#74)

## [0.3.1] - 2026-12-23

### Added

- Added guided `gettomo setup` with a 2-prompt provider and model picker when Paseo is running locally, runtime probing across Paseo, Orca, Herdr, and Rex, starter `@engineering` team creation, and `0600` atomic `config.yaml` persistence with exit-4 protection on damaged stores. (#65, #71)
- Added guided `gettomo <slack|discord|telegram> setup` wizards with automatic Slack app creation via `SLACK_CONFIG_TOKEN` and `apps.manifest.create`, clipboard manifest fallback, Telegram `/start` owner discovery, channel status bindings, best-effort welcome DMs, and opt-in background daemon startup. (#65, #68, #71)
- Added the version-pinned AI onboarding prompt in `README.md` and `README.zh-CN.md` backed by `docs/agent-setup.md` for consent-gated installation, existing-team preservation, Git-conditional project notes, and JSON-verified test turns. (#71, #72)

### Changed

- Parallelized `Release E2E` integration tests across four balanced matrix shards via `scripts/integration-shards.ts` and pinned global npm install examples to `gettomo@latest`. (#66, #70)

### Fixed

- Fixed `settings.interactivity.is_enabled` in `docs/slack-manifest.yaml` and `SLACK_APP_MANIFEST_YAML` with manifest schema validation tests, redacted local paths from `gettomo panel --json` config errors, enforced Socket Mode host verification, and kept Telegram group bindings status-only. (#65, #67)

## [0.3.1-beta.3] - 2026-12-23

### Added

- Added automatic Slack app creation to `gettomo slack setup` via `SLACK_CONFIG_TOKEN`, calling `apps.manifest.create` with `generate_app_token: true` to mint the Socket Mode `xapp-...` token and `auth.test` to detect the human `U...` owner ID. (#71)
- Added `docs/agent-setup.md` and one-click copyable AI onboarding prompts in `README.md` and `README.zh-CN.md` so coding agents can install GetTomo, tailor Friends and project notes to a repository, and verify end-to-end coordination. (#71)

### Changed

- Simplified interactive `gettomo setup` to a 2-prompt flow that auto-selects Paseo when reachable, asks only for provider and model, and creates the `@engineering` starter team immediately. (#71)
- Defaulted channel setup DM routing to `@engineering`, skipped empty channel-binding loops on newly created bots, and offered immediate background daemon startup after pairing. (#71)
- Parallelized `Release E2E` integration suites across four balanced matrix shards via `scripts/integration-shards.ts`. (#70)

## [0.3.1-beta.2] - 2026-12-23

### Fixed

- Fixed `settings.interactivity.is_enabled` in `docs/slack-manifest.yaml` and `SLACK_APP_MANIFEST_YAML`, and added Slack manifest schema key and scope validation tests. (#67)
- Updated `gettomo slack setup` to copy the Slack manifest YAML directly to the clipboard with a terminal print fallback and open `https://api.slack.com/apps?new_app=1` so Slack's workspace picker is never skipped. (#68)

### Changed

- Pinned global npm install examples in the READMEs, release guides, and packaged CLI README to `gettomo@latest`. (#66)

## [0.3.1-beta] - 2026-12-23

### Added

- Added `gettomo setup` and `gettomo <slack|discord|telegram> setup` with interactive terminal prompts, provider and model pickers, runtime probing, starter team creation, channel discovery, welcome DM verification, and opt-in background daemon startup.
- Persisted default runtime settings in `config.yaml` with `0600` atomic writes, precedence checks, and exit-4 protection against overwriting damaged state.

### Fixed

- Sanitized home config failures in `gettomo panel --json`, enforced Socket Mode host checks in Slack verification, and kept Telegram group bindings status-only even on legacy records.

## [0.3.0] - 2026-12-23

### Added

- Publish verified tag builds to GitHub Releases and optionally to npm through Trusted Publishing.
- Connect a Discord bot as a Friend with `gettomo discord connect --friend <name>`. Public team tasks use native Discord threads with `--activity summary|detailed`. Trusted channels can opt in to full replies with `--share-results`. (#44, #55)
- Inspect workspaces, threads, and agents across runtimes with `gettomo panel --json`. (#46)
- Added a Photon-style channel coverage plan (`test:channels:plan`), standalone loopback suites (`test:slack:e2e`, `test:telegram:e2e`, `test:discord:e2e`, `test:channels:e2e`), and opt-in live smokes (`test:slack:live`, `test:telegram:live`, `test:discord:live`). The Discord smoke covers Gateway resume. (#58, #59)
- Added tiered Paseo live smoke tests (`test:live:smoke`), a live plan gate (`test:live:plan`), and ready-model selection for the fast tier. Out-of-band agent and workspace cleanup fails closed, with `test:live:sweep` for recovery. (#60)

### Changed

- Archived the Paseo UI plugin and kept the CLI headless. (#47)
- Updated the Dango identity, published a bilingual README, and expanded the operational guides. (#41, #42)
- Moved the full integration suite to the release check and ran it on release tags. (#46, #56)

## [0.2.0] - 2026-12-22

### Added

- Publish pull requests with `gettomo deliver`. (#36)

### Changed

- Rebranded the CLI as GetTomo and published `gettomo` on npm. The default home is `~/.gettomo`, with automatic reuse of an existing `~/.agent-friends` home. (#36, #38)

## [0.1.0] - 2026-12-21

### Added

- Released the local `friends` coordinator CLI with Paseo integration and a SQLite ledger. (#4, #6)
- Added parallel delegation and result synthesis. (#14)
- Added Slack Socket Mode, interactive approval cards, and session continuity in Slack DMs. (#10, #16, #18)
- Added routing suggestions and private daily briefings. (#20)
- Added Telegram and Discord bot channels and support for Orca, Herdr, and Rex terminal runtimes. (#24, #26)
- Run terminal edits in isolated Git worktrees with `--edit`. (#31)
