# Integration tests agent guide

Jump to the target section by line range and filter with `-t` instead of reading whole 3,000-line files.

## Suites and landmarks

| File | Covers and line landmarks |
| --- | --- |
| `cli-sandbox.ts` | Shared `sandbox()`, `buildCli()`, `COORDINATOR_REPLY`, and `assignmentPlan()` helpers against `apps/cli/dist/gettomo.js` |
| `cli-smoke.test.ts` | Fast built-CLI smoke, tarball audit, and `.gettomo` home initialization (`bun run test:smoke`) |
| `cli-e2e.test.ts` | `1-124` ledger v1 upgrade and foreign DB guards; `125-245` avatars; `246-476` `@team` coordination; `477-2061` core CLI and `panel --json`; `2062-2248` live sessions, `--reuse`, `route`, `suggest`; `2249-2496` coordinator schedules; `2497-3009` queued runs and `notes`; `3010-3225` daemon locks and `--color` |
| `slack.test.ts` | `23-528` `slackSandbox` fixture; `529-1547` CLI, bindings, pairing, slash commands, DMs; `1548-1746` tool approval cards and stall alerts; `1747-2144` DM continuation, `suggest`, daily briefing; `2145-2952` Socket Mode recovery, checklists, Stop buttons, anywhere-mentions; `2953-3077` queued run controls (`bun run test:slack:e2e`) |
| `bots.test.ts` | Parameterized over `telegram` and `discord`: `30-1978` owner DMs, migrations, bindings, long-reply chunking, daemon crash recovery, secondary `--friend` Discord bots; `1979-2696` Turn UX parity, reactions, checklists, Stop buttons, DM continuation (`bun run test:telegram:e2e`, `bun run test:discord:e2e`) |
| `terminal-runtimes.test.ts` | `1-476` `orca`, `herdr`, `rex` ticket handoff and recovery; `477-619` `--edit` Git worktrees; `620-942` `gettomo deliver` |
| `setup.test.ts`, `setup-channels.test.ts` | Non-interactive and interactive `gettomo setup`, Slack manifest auto-create, Telegram and Discord pairing wizards |
| `mcp.test.ts` | MCP stdio subprocess tools and isolation, with `mcp-sandbox.ts` shared by terminal delivery tests |
| `rpc-sdk.test.ts` | End-to-end `@gettomo/sdk` client driving `gettomo rpc` over stdio |

## Rules

1. **Targeted runs.** Filter big suites with `bun test --timeout 120000 -t "<pattern>" ./tests/integration/<file>.test.ts`. Suites spawn `apps/cli/dist/gettomo.js` and run `buildCli` in `beforeAll`.
2. **Channel scenario tracking.** `slack.test.ts` wraps `bun:test` via `trackScenario(cliScenarios.slack)` from `packages/channels/test/channel-test-plan.ts`; register new Slack e2e tests through `slackTest` or the wrapped `test` helper so full runs verify command coverage, and run `bun run test:channels:plan` after editing channel CLI flags.
