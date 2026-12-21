# Run Friends in Orca, Herdr or Rex

Choose a local terminal manager to run a Friend through Codex or Claude Code. You need Bun, the manager's CLI and a signed-in model CLI. This path works without a Paseo daemon. Paseo remains the default and its native panel only shows Paseo work.

## Choose a host

Run the commands from a trusted project directory. Set `FRIENDS_RUNTIME` for your shell or put `--runtime rex`, `--runtime herdr` or `--runtime orca` after a command to override it.

| Runtime | Setup | Location of each turn |
| --- | --- | --- |
| `orca` | Start the local Orca runtime and add your project to it. Run from the root of the registered worktree. | A terminal in that specific local worktree. |
| `herdr` | Start or select a local named Herdr session. Set `FRIENDS_HERDR_SESSION` to its name. | The root pane returned by a new background workspace. |
| `rex` | Install Rex with the local server available. | A new session running the worker directly. |

For example, from a checkout of your project:

```sh
export FRIENDS_RUNTIME=rex
friends models
friends create dev --preset engineer --model claude/sonnet
friends ask dev "Review the login redirects" --request-id redirect-check
friends sessions --live
friends resume 1 "Which test covers that?"
```

Use the task number from your own output. Groups, suggestions, request IDs and the CLI's existing `--no-wait` flow work the same way. Keep the runtime, named session or app profile, and provider home settings when collecting a reply or continuing a conversation. The worker pins the caller's home and provider configuration paths even if the terminal starts with a different login environment. `friends sessions` lists saved links across hosts. `friends sessions --live` lists only this runtime's managed sessions in the current project.

A Friends daemon uses one runtime per Friends home. To keep the normal Paseo coordinator running, set `FRIENDS_HOME` to a separate directory before initializing profiles and starting another coordinator. A detached `friends daemon start --runtime rex` inherits that choice. An already running coordinator keeps its existing choice. A chat connection uses its coordinator's runtime.

## Models and permissions

- `codex/` uses the local catalog from `codex debug models`. To supply a list explicitly, set `FRIENDS_CODEX_MODELS` to comma-separated model IDs without the provider prefix.
- `claude/` offers Claude Code's `sonnet`, `opus` and `haiku` aliases. Set `FRIENDS_CLAUDE_MODELS` to replace them with explicit IDs. The provider ultimately determines availability. An existing profile with a supported provider keeps its configured model.
- To specify an executable, set `FRIENDS_ORCA_BIN`, `FRIENDS_HERDR_BIN`, `FRIENDS_REX_BIN`, `FRIENDS_CODEX_BIN` or `FRIENDS_CLAUDE_BIN` to a trusted absolute path. On macOS the adapter also checks the standard Orca and Rex app bundles.

Turns are noninteractive. [Codex](https://developers.openai.com/codex/noninteractive/) requests a read-only sandbox. [Claude Code](https://code.claude.com/docs/en/headless) runs with the Read, Glob and Grep tools, user settings only, strict MCP configuration and `dontAsk` permission mode. Use a trusted local installation and project. CLI configuration, hooks and authentication apply in the terminal's environment. These adapters do not offer interactive permission approval or unattended editing.

## Session ownership and recovery

A turn gets a fresh terminal and resumes the provider's recorded conversation. Closing the terminal after completion is safe. Friends does not attach to arbitrary existing terminal panes or import their scrollback. Avoid driving the same provider conversation through a second client.

The model CLI keeps its native conversation. The Friends home keeps private per-runtime SQLite files (`orca.db`, `herdr.db`, `rex.db`) with session IDs, pending prompt text, replies and timing data alongside the existing task ledger. Protect them and their sidecars. Local processes running as you can read them.

If a terminal never claims a launch, Friends revokes that handoff and permits a retry with the same request ID. Once claimed, a turn is never sent again automatically. A wait timeout leaves it running. Use `friends resume <task-id>` without a prompt to collect it. If the worker was killed, check the provider and terminal before starting replacement work. A missing or unverifiable result blocks continuation. Preserve damaged files for recovery.
