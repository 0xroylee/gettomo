# Integration tests agent guide

Search for the fixture or test name below, then filter the suite with `-t`.

## Suites and landmarks

| File | Fixtures and test groups |
| --- | --- |
| `cli-sandbox.ts` | Shared `sandbox()`, `buildCli()`, `COORDINATOR_REPLY`, and `assignmentPlan()` helpers against `apps/cli/dist/gettomo.js` |
| `cli-smoke.test.ts` | Fast built-CLI smoke, tarball audit, and `.gettomo` home initialization (`bun run test:smoke`) |
| `cli-e2e.test.ts` | Start at `coordinated group work`, `gettomo e2e (scripted runtime)`, `live session management`, `session routing protections`, `local chat bridge daemon`, `queued group runs` or `project notes`. Search for `ask --reuse` for receipt checks. |
| `slack.test.ts` | Use `slackSandbox` and `slackTest` for Socket Mode, DMs and approvals. Search for `group run controls in Slack` for queued work. Run `bun run test:slack:e2e`. |
| `bots.test.ts` | The shared `exercise` fixture covers Telegram and Discord DMs, Activity Center, crash recovery, checklists and Stop buttons. Run `bun run test:telegram:e2e` or `bun run test:discord:e2e`. |
| `terminal-runtimes.test.ts` | Use `setup(runtime: string)` to locate the fake terminal executables. Search for `--edit` and `deliver` for worktree handoff and delivery. |
| `plugin.test.ts`, `plugin-fixture.ts` | Installation and data retention. The chat suites use `demoPlugin`. Run `bun run --cwd plugins/team-manager test:e2e` or `bun run --cwd plugins/github-review test:e2e` for the corresponding worker. |
| `setup.test.ts`, `setup-channels.test.ts` | Non-interactive and interactive `gettomo setup`, Slack manifest auto-create, Telegram and Discord pairing wizards |
| `mcp.test.ts` | MCP stdio subprocess tools and isolation, with `mcp-sandbox.ts` shared by terminal delivery tests |
| `sdk-teams.test.ts`, `sdk-spaces.test.ts` | Team workflows, installed README examples and legacy Space compatibility |
| `rpc-sdk.test.ts` | End-to-end `@gettomo/sdk` client driving `gettomo rpc` over stdio |

## Rules

1. **Targeted runs.** Filter big suites with `bun test --timeout 120000 -t "<pattern>" ./tests/integration/<file>.test.ts`. CLI suites build `apps/cli/dist/gettomo.js` before spawning it.
2. **Channel scenario tracking.** `slack.test.ts` wraps `bun:test` via `trackScenario(cliScenarios.slack)` from `packages/channels/test/channel-test-plan.ts`; register new Slack e2e tests through `slackTest` or the wrapped `test` helper so full runs verify command coverage, and run `bun run test:channels:plan` after editing channel CLI flags.
