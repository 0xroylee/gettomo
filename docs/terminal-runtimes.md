# Run GetTomo in Orca, Herdr or Rex

## Save a terminal runtime

Orca, Herdr, and Rex are local terminal runtimes, not models or chat bots. They host the local terminal panes and sessions where GetTomo launches a teammate's model CLI, such as Codex or Claude Code, without a Paseo daemon. Paseo remains the default runtime. See the [glossary](../GLOSSARY.md).

Run `gettomo setup` to see detected terminal hosts and choose your default. For scripted Herdr setup, use `gettomo setup --yes --runtime herdr --herdr-session <name>`. The wizard saves the runtime and Herdr session in `$GETTOMO_HOME/config.yaml`. Flags and environment variables override saved defaults. You need Bun, the runtime's CLI, and a signed-in model CLI.

## Choose a host

Run the commands from a trusted project directory. Set `GETTOMO_RUNTIME` for your shell or put `--runtime rex`, `--runtime herdr`, or `--runtime orca` after a command to override it.

| Runtime | Setup | Location of each turn |
| --- | --- | --- |
| `orca` | Start the local Orca runtime and add your project to it. Run from the root of the registered worktree. | A terminal in that specific local worktree. |
| `herdr` | Start or select a local named Herdr session. Set `GETTOMO_HERDR_SESSION` to its name. | The root pane returned by a new background workspace. |
| `rex` | Install Rex with the local server available. | A new session running the worker directly. |

For example, from a checkout of your project:

```sh
export GETTOMO_RUNTIME=rex
gettomo models
gettomo create dev --preset engineer --model claude/sonnet
gettomo ask dev "Review the login redirects" --request-id redirect-check
gettomo sessions --live
gettomo resume 1 "Which test covers that?"
```

Use the task number from your own output. Teams, suggestions, request IDs, and the CLI's existing `--no-wait` flow work the same way. Keep the runtime, named session or app profile, and provider home settings when collecting a reply or continuing a conversation. The worker pins the caller's home and provider configuration paths even if the terminal starts with a different login environment. `gettomo sessions` lists saved links across hosts. `gettomo sessions --live` lists only this runtime's managed sessions in the current project.

A GetTomo daemon uses one runtime per GetTomo home. To keep a Paseo daemon running alongside another runtime, set `GETTOMO_HOME` to a separate directory before initializing profiles and starting the second daemon. A detached `gettomo daemon start --runtime rex` inherits that choice. An already running daemon keeps its existing choice. Headquarters chat bridges use their daemon's runtime.

## Models and permissions

- `codex/` uses the local catalog from `codex debug models`. To supply a list explicitly, set `GETTOMO_CODEX_MODELS` to comma-separated model IDs without the provider prefix.
- `claude/` offers Claude Code's `sonnet`, `opus`, and `haiku` aliases. Set `GETTOMO_CLAUDE_MODELS` to replace them with explicit IDs. The provider ultimately determines availability. An existing profile with a supported provider keeps its configured model.
- To specify an executable, set `GETTOMO_ORCA_BIN`, `GETTOMO_HERDR_BIN`, `GETTOMO_REX_BIN`, `GETTOMO_CODEX_BIN`, or `GETTOMO_CLAUDE_BIN` to a trusted absolute path. On macOS the adapter also checks the standard Orca and Rex app bundles.

Turns are noninteractive. By default [Codex](https://developers.openai.com/codex/noninteractive/) requests a read-only sandbox. [Claude Code](https://code.claude.com/docs/en/headless) runs with the Read, Glob, and Grep tools, user settings only, strict MCP configuration, and `dontAsk` permission mode. Use a trusted local installation and project. CLI configuration, hooks, and authentication apply in the terminal's environment. These adapters do not offer interactive permission approval.

## <a name="let-a-friend-edit-files"></a>Let a teammate edit files

Add `--edit` to `gettomo ask` to start a session that can change files. GetTomo creates a Git worktree for that session and runs the provider there. Your checkout, its branch, and its uncommitted changes stay untouched.

```sh
gettomo ask dev "Fix the login redirect" --edit --runtime rex
gettomo resume 1 "Also add a test" --edit --runtime rex
```

The reply shows where the edits are, the commit they started from, and how to continue. `gettomo sessions --live` lists the same path. Each `--edit` command starts or continues one teammate's session on local Paseo, Orca, Herdr, or Rex. Several editable sessions can run at the same time, each in its own worktree. Remote Paseo, teams, `--reuse`, and routing refuse `--edit` before anything is sent.

- **Opt-in.** Use `--edit` for a direct local ask or [`--edit-workers`](groups.md#let-team-workers-edit) for the workers of a fresh local team request. Prompt text, Slack messages from headquarters and daemon follow-ups cannot grant edit access.
- **Fixed per session.** Every follow-up must repeat the session's access: include `--edit` for an editable session and leave it out for a read-only one. GetTomo refuses a mismatch before sending. That includes repeating a request ID with different flags. Because headquarters chat and the daemon never add the flag, they cannot continue an editable session. On terminal runtimes, Codex applies `--sandbox` on each resumed run and Claude Code applies its tool list on each run, so GetTomo passes the recorded access on every turn.
- **Permissions.** Codex runs with `--sandbox workspace-write`. Its sandbox can write to the worktree and Codex's temporary directories, but not to Git metadata, and it has no network access. Claude Code gets Read, Glob, Grep, Edit, and Write with `acceptEdits`, which accepts edits inside the worktree and denies the rest. Claude Code has no shell. Neither provider can commit, merge, push, or publish through GetTomo.
- **Not a sandbox.** A worktree separates changes, not trust. The provider runs as you, with your CLI settings and hooks, and can read anything you can read.

### Worktrees

Each editable session gets `<home>/worktrees/<session-id>`, a detached worktree created from the commit at `HEAD` when you asked. Repository hooks do not run during creation. GetTomo records the worktree before the first turn. Local Paseo keeps its own permission settings. Approve any file edits in Paseo. Later turns, including after a CLI restart, use the same worktree. Separate sessions never share one, so two teammates can edit the same file independently. A repeated request ID reuses its original session and worktree.

`GETTOMO_HOME` must be outside the repository, and `<home>/worktrees` must be a real directory rather than a symbolic link. GetTomo needs a commit to start from and does not work in a bare repository.

To review and clean up:

```sh
git -C <worktree> status
git -C <worktree> diff
git -C <worktree> switch -c gettomo/login-fix   # keep the work on a branch
git -C <your-checkout> worktree list
git -C <your-checkout> worktree remove <worktree>   # refuses if it has changes
```

Merging and publishing stay your decision; [`gettomo deliver`](#deliver-edits-as-a-pull-request) opens a pull request only after your approval. Removing a worktree ends its session: GetTomo then refuses to continue it rather than recreate the worktree.

Before each turn, GetTomo and the terminal worker check that the worktree is the directory Git created, that it is registered with the original repository, and that its `.git` file belongs to it rather than to another worktree. A missing, moved, replaced, or unverifiable worktree, or a damaged record, blocks the session with exit status 4. If the worktree changes while a turn is being handed to the terminal, the provider does not run and that task fails with exit status 1. Nothing is sent and nothing is deleted. If you moved the directory, move it back to continue. Otherwise inspect it, keep what you need, and start a new session.

## Deliver edits as a pull request

`gettomo deliver` turns the edits of a completed `--edit` task into one branch and one GitHub pull request. Only the latest completed task of an idle editable session on this host qualifies.

```sh
gettomo deliver preview 12 --check "bun run check"
gettomo deliver verify 12 --check "bun run check"
gettomo deliver publish 12 --check "bun run check" --approve 3f9a0c1d2b4e5f60
```

`verify` runs the proposed checks on the exact candidate in a disposable worktree and prints its commit. It does not push or open a PR.

`preview` writes nothing to your checkout or the worktree. It fetches the base branch's objects without updating remote-tracking branches or `FETCH_HEAD`, then stages the worktree's files into a temporary index and shows:

- the repository, base branch and its head, the commit the session started from, and the branch to create, defaulting to `gettomo/task-<id>` under `gettomo/`
- every file that would be published
- changed paths kept out: `.env` files, keys and certificates, credential files and directories, local databases, GetTomo state directories, and all `MEMORY.md`, `ROLE.md`, or `friend.yaml` files
- untracked files Git ignores, which stay in the worktree
- an approval code

If the base moves after review, use `gettomo deliver target --repo <owner/repo> --base <branch> --commit <reviewed-commit> --tree <reviewed-tree> --json` to compare the reviewed parent (`from`) with the current remote head (`baseHead`) without fetching. The [Factory worker](../plugins/vercel-factory/README.md#resume-a-task) handles this check on resume.

For a fresh candidate, pass `--onto <baseHead> --tree <original-tree>` to `preview`, `verify` and `publish`. The original tree pins the edits in the builder’s worktree. Git combines those edits with the new base in a temporary index and stops if the same file needs a content merge. Inspect and review the new candidate before using its new approval code. If publication may have started, check for the existing PR first.

The approval code covers the content, the remote name, the resolved repository, the base and its head, the branch, the title, and the checks. `publish` recomputes everything and refuses with exit 5 if any of it changed, including a moved base branch. It then:

1. refuses an existing branch with other content, an open pull request with another head, or any closed or merged pull request for the branch, before writing anything
2. runs every `--check` command in a disposable worktree of the exact commit. A failing check publishes nothing
3. confirms the remote, the existing branch and pull request, and the base head again, then pushes the new branch with a lease that requires it to be absent
4. checks the base head once more, then opens the pull request with `gh`, or finds the one it already opened

The commit records the base head and the number of checks with a SHA-256 digest of their commands. The commands stay local because they can name local paths. The same inputs always produce the same commit, and a different set of checks is a different commit. GetTomo records each push in `deliveries/` under the GetTomo home. If the branch is absent after a push attempt, use a fresh branch name. GetTomo cannot distinguish a failed push from a deleted branch after a lost reply. Repeating `publish` after a lost reply runs the checks again and then finds the same branch and pull request. Nothing is published twice. GetTomo never merges, force-pushes, or reopens a pull request.

The remote's fetch and push URLs must each resolve to the same single `github.com` repository after every `insteadOf`, `pushInsteadOf`, and `pushurl` setting. Other destinations, several URLs, and custom transports are refused. URLs with credentials are never printed. The pull request title defaults to `Deliver gettomo task #<id>`, so the task prompt is never published unless you pass `--title`. The body states how many checks passed, their digest, and the published files only.

Requirements: Git, the GitHub CLI `gh` signed in to an account that can push to the repository, and a session whose start commit is on the remote's base branch. `GETTOMO_GH_BIN` selects another `gh` executable by absolute path. Your checkout and the session's worktree are never modified.

## Session ownership and recovery

A turn gets a fresh terminal and resumes the provider's recorded conversation. Closing the terminal after completion is safe. GetTomo does not attach to arbitrary existing terminal panes or import their scrollback. Avoid driving the same provider conversation through a second client.

The model CLI keeps its native conversation. The GetTomo home keeps private per-runtime SQLite files `orca.db`, `herdr.db`, and `rex.db` with session IDs, pending prompt text, replies, and timing data alongside the existing task ledger. Protect them and their sidecars. Local processes running as you can read them.

If a terminal never claims a launch, GetTomo revokes that handoff and permits a retry with the same request ID. Once claimed, a turn is never sent again automatically. A wait timeout leaves it running. Use `gettomo resume <task-id>` without a prompt to collect it. If the worker was killed, check the provider and terminal before starting replacement work. A missing or unverifiable result blocks continuation. Preserve damaged files for recovery.

`gettomo panel --json` includes `dispatchFailures` when a first-turn handoff was revoked in the current directory and runtime profile and the task and delivery receipt both record a failure. The entry gives the task ID, status and `gettomo task <task-id>` to inspect the recorded error locally. A successful retry with the same request ID clears the failure from the panel. For older failures without recorded workspace information, use `gettomo task <task-id>` or `gettomo briefing`.
