# @gettomo/cli agent guide

## Module owners

| Area | Owner |
| --- | --- |
| Binary entry, `$EDITOR` spawn, `--terminal-worker` handoff | `src/main.ts` |
| Global flags, `commandTable` dispatch, adapter layer wiring | `src/cli.ts`, `src/cli-context.ts`, `src/args.ts` |
| Work commands: `ask`, `resume`, `route`, `suggest`, `tasks`, `task`, `link`, `attach`, `deliver`, `briefing`, `run` | `src/commands-work.ts` |
| Roster and notes commands: `init`, `list`, `show`, `create`, `set`, `edit`, `remember`, `memory`, `group`, `notes` | `src/commands-roster.ts` |
| Ops commands: `models`, `sessions`, `inbox`, `activity`, `bridge`, `daemon`, `slack`, `telegram`, `discord`, `panel`, `rpc` | `src/commands-ops.ts` |
| Plugin installation, channel bindings and worker lifecycle | `src/plugins.ts`, `src/plugin-host.ts` |
| Interactive `setup` and channel pairing wizards | `src/onboarding/setup.ts`, `src/onboarding/channel-setup.ts`, `src/onboarding/prompts.ts`, `src/onboarding/team-state.ts` |
| Redacted headless JSON projection for `gettomo panel --json` | `src/panel.ts` |
| MCP handshake, tool schemas and calls | `src/mcp.ts`, `tests/integration/mcp.test.ts` |
| Persistent stdio JSON-RPC 2.0 server for `gettomo rpc` | `src/rpc.ts` |
| Plain, rich, and `--json` output, help text, and ANSI theme | `src/format.ts`, `src/help.ts`, `src/theme.ts`, `src/onboarding/theme.ts` |
| Unit tests | `test/cli.test.ts`, `test/rpc.test.ts`, `test/format.test.ts`, `test/onboarding-ui.test.ts`, `test/theme.test.ts` |

## Invariants

1. **Headless redaction and prefixes.** `src/panel.ts`, `src/rpc.ts` and `src/mcp.ts` sanitize storage and runtime errors through `sanitizePanelError`, force `access: "read-only"`, verify current-workspace session visibility before reading threads, and prepend `panel:`, `sdk:` or `mcp:` to request IDs so `ask --reuse` skips them.
2. **Flag, help, and exit-code parity.** Every `commandTable` entry and `setup` supports `--json` and maps `FriendsError.code` through `exitCodeFor` to exit statuses `0` through `6`. Update `src/help.ts` whenever commands or flags change.
3. **Built binary for subprocess e2e.** `bun run --filter @gettomo/cli build` bundles `src/main.ts` to `dist/gettomo.js`; rebuild before running a single `tests/integration` suite that spawns the built binary directly.
