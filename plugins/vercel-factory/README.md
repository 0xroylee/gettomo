# Run one Vercel Board task locally

Use GetTomo to fix a bug on Paseo or Orca. A second teammate reviews the tested change. You approve publication from the terminal. The plugin returns the verified GitHub PR to the Board thread and leaves merging to you.

## Requirements

Use Bun 1.4.4 or later, Node.js 24, Git, and the GitHub CLI. Configure Git to push to the target repository and sign in to `gh` with an account that can open pull requests there. Use a trusted repository and trusted checks. A worktree separates edits, but agent tools and checks run with your local permissions.

- **Paseo.** Start the local Paseo daemon and sign in to your coding provider. GetTomo defaults to `ws://127.0.0.1:6767/ws`. To use a different URL, pass it to `gettomo setup --runtime paseo --paseo-url <url>` with `localhost`, `127.0.0.1`, or `[::1]` as the host.
- **Orca.** Start Orca, make sure its CLI is installed, and register the target checkout as a worktree in Orca. Install Codex or Claude Code and sign in to that CLI on the same machine.

Run Factory directly from the terminal without chat pairing.

For new local Paseo Codex builders, you can [save an edit permission mode](https://github.com/0xroylee/gettomo/blob/v0.5.4/docs/configuration.md#local-paseo-edit-permissions) in your private GetTomo home. The default leaves permissions to Paseo. Review and PR approval are separate.

## Install with GetTomo

Install GetTomo CLI 0.6.0 and the Board CLI, which provides the `vb` command. Then install Factory 0.2.0 in a separate GetTomo home.

```sh
npm install -g gettomo@0.6.0 @vercel/board@0.89.0
export GETTOMO_CLI="$(command -v gettomo)"
export GETTOMO_HOME="$HOME/.gettomo-factory"
"$GETTOMO_CLI" plugin install vercel-factory
```

To upgrade Factory, rerun `gettomo plugin install vercel-factory` with the same `GETTOMO_HOME`. This keeps your settings and task bindings. Check for `vercel-factory 0.2.0 standalone` with `gettomo plugin list`.

Since 0.5.6, the CLI refuses to replace a newer installed worker when a registry or checkout offers an older one. If this happens, check your registry and keep using the installed version. Use `--from` only for a trusted local package, including an intentional rollback after backing up the Factory home.

For a local package, unpack the plugin tarball and run `"$GETTOMO_CLI" plugin install vercel-factory --from /path/to/package` with the directory containing `worker.js` and `package.json`. You can then follow [Assign work](#assign-work) using a separate Board installation.

## Install from source

From the GetTomo checkout, run these commands. The plugin package builds separately from the CLI and SDK.

```sh
bun install --frozen-lockfile
bun run --filter @gettomo/cli build
npm ci --prefix plugins/vercel-factory --workspaces=false --ignore-scripts
bun run --cwd plugins/vercel-factory build
export PATH="$PWD/plugins/vercel-factory/node_modules/.bin:$PATH"
export GETTOMO_CLI="$PWD/apps/cli/dist/gettomo.js"
export GETTOMO_HOME="$HOME/.gettomo-factory"
"$GETTOMO_CLI" plugin install vercel-factory
```

To update a previous source installation, rebuild the CLI and plugin, then repeat `plugin install vercel-factory` with the same home. This keeps your configuration and task bindings. The CLI accepts stable 0.1.x and 0.2.x packages declaring support for standalone API 1. If you installed an earlier preview, reinstall before running a task.

## Assign work

1. Start a local Board server. For a source installation, open a second terminal in the GetTomo checkout and use `plugins/vercel-factory/node_modules/.bin/vb` in place of `vb`. Keep the server running.

   ```sh
   vb serve --no-inspect --no-open --dir "$HOME/.gettomo-board"
   ```

2. In the original terminal, change to the root of your target repository. Check out the base branch at the same commit as its counterpart on `origin`. Both fetch and push URLs for `origin` must resolve to the same GitHub repository. Keep the GetTomo home outside the checkout. The example uses Paseo. For Orca, replace `--runtime paseo` with `--runtime orca`.

   ```sh
   unset BOARD_PROFILE
   export BOARD_URL=http://127.0.0.1:4100/api/board
   "$GETTOMO_CLI" setup --runtime paseo
   "$GETTOMO_CLI" list
   ```

   Choose a model in setup and confirm that `list` shows two teammates. On a fresh home, setup creates `max` and `alex` after you pick a model. If setup reports `No ready models`, check your runtime and provider sign-in, then rerun setup. Orca setup can save a roster while the Orca launcher is missing. Confirm the launcher is installed and the target checkout is registered before assigning a task.

   ```sh
   vb tasks create engineering 'Fix the failing login regression test.' --for gettomo --json
   ```

   Copy `task.id` and `task.task.owner` from the JSON output. Use two different teammates from the roster. The setup example uses Max to build and Alex to review.

3. From the root of your checkout on the base branch, run the setup wizard.

   ```sh
   "$GETTOMO_CLI" plugin setup vercel-factory
   ```

   The wizard reads the GitHub repository from `origin` and the base from your current branch. Confirm both and enter the Board owner ID, a dedicated channel outside automatic Eve watchers, two different teammates and a trusted check command. Checks run in a fresh worktree, so include any dependency setup they need. Keep credentials out of the command. For hosted Board, unset `BOARD_URL` first and enter your team and optional Board name. The wizard reports local Paseo connectivity and Orca CLI detection.

   The wizard verifies your Board identity and saves privately with mode `0600` only after confirmation. It never claims work, runs your checks or publishes. Cancel with Ctrl+C or decline the final prompt. On rerun, leave the check blank to keep all saved checks. Saved tasks depend on the original settings, so use another GetTomo home to change settings once tasks are bound.

   **Manual alternative.** Save the configuration below as `$GETTOMO_HOME/plugins/vercel-factory/data/config.json`. Replace the owner, repository, absolute checkout path, base, and check command. Use one GetTomo home per Board and project. Run only checks that work in a fresh worktree.

   ```json
   {
     "url": "http://127.0.0.1:4100/api/board",
     "owner": "local:user:ada",
     "channel": "engineering",
     "checkout": "/path/to/web",
     "repo": "acme/web",
     "base": "main",
     "builder": "max",
     "reviewer": "alex",
     "checks": ["node --test"]
   }
   ```

   For a hosted [Vercel Board](https://github.com/vercel/board), unset `BOARD_URL` and replace `url` with `team` and the optional `board` name. Use the owner's Board credentials. Leave `BOARD_PROFILE` unset.

   Use a dedicated channel outside any automatic Eve watcher. The plugin takes only tasks written and assigned directly by the configured owner to their `gettomo` profile. A watcher that ignores Board assignment can independently start the same work.

4. Restrict access to the file and claim one task. Replace `paseo` with `orca` to use Orca.

   ```sh
   chmod 600 "$GETTOMO_HOME/plugins/vercel-factory/data/config.json"
   "$GETTOMO_CLI" plugin run vercel-factory --runtime paseo --channel engineering --once
   ```

   For this source build, replace `gettomo` in the printed commands with `"$GETTOMO_CLI"`.

   Follow progress on stderr, including when using `--json`. The Board task ID identifies the assignment for `plugin run vercel-factory --resume`. The local task ID appears once the builder reports it and identifies the edit for `gettomo task`. The final result, including any local approval command, goes to stdout. Keep it private.

   The worker records its start in the task thread. GetTomo creates an isolated worktree and runs the checks on the proposed commit. A separate session receives the full diff as data. Diffs over 192 KiB stop the review. Setup failures and ambiguous results stop for local inspection. Resolve the prerequisite, unblock the task, and resume it. A plain grep miss, a check exiting 1 with assertion evidence, or a distinct reviewer requesting changes for this tree allows one repair in the original session. The worker repeats checks and independent review before requesting approval. A second failure blocks the task. After a pass, the worker blocks the task on Board and prints the changed files, commit, and approval command locally.

5. Inspect the commit with the printed `git show` command and read the proposed GitHub title and body. The default uses the changed files, independent review and delivery record. It omits Board text, check commands and logs. To describe the user-visible fix, edit any of these public fields while the reviewed task is on hold.

   ```sh
   "$GETTOMO_CLI" plugin run vercel-factory --resume 812 \
     --pr-title "Keep the selected filter on refresh" \
     --summary "Restore the selected filter when the list reloads." \
     --observed "Refreshing the list cleared the filter." \
     --limits "Verified on desktop only."
   ```

   Use only text safe to publish. Keep each field on one line, with at most 100 characters for the title and 500 for each other field. Omit unavailable evidence. Each edit updates the local proposal and approval code while preserving the reviewed commit. A plain resume shows the saved proposal. Once publication starts, edit an existing PR directly on GitHub. Recovery leaves human edits intact.

6. To publish, run the printed command with your own task ID and the latest code.

   ```sh
   "$GETTOMO_CLI" plugin run vercel-factory --resume 812 --approve <code>
   ```

   GetTomo rechecks the candidate and destination before publishing. It posts the link as an internal Board reply. It never merges or deploys.

## Resume a task

Use the original checkout, host, GetTomo home, and Board account. If you opened a new terminal, export the same `GETTOMO_HOME` and, for a local Board, the same `BOARD_URL`. Keep the task ID separate from the local teammate task numbers.

- For a lost preview, run `gettomo plugin run vercel-factory --resume 812` with the Board task ID.
- For a permission pause, inspect the original builder in the runtime and answer its pending request there. Sending another prompt can replace the turn that GetTomo needs to collect. Run `vb tasks unblock 812` and then `gettomo plugin run vercel-factory --resume 812` with your Board ID. The worker collects the same local task.
- If GetTomo cannot identify the original turn, inspect `gettomo task <local-task>` and the session before continuing. Preserve the worktree. A different turn’s reply cannot establish completion of the original edit. If the builder has failed, confirm it has stopped and assign a new task for the remaining work.
- If a final check fails before any write, the task returns to a hold. Inspect the local error and retry the approval command after resolving the problem. The worker rereads the trusted configuration before each remote write. If the branch changes after push, inspect its remote head against the reviewed commit before retrying. A settings change requires a new approved task.
- If publication stops after a push or PR creation, run `gettomo plugin run vercel-factory --resume 812` first. This can recover a matching PR without permitting a new write, even if the base has advanced. If GitHub is unavailable, retry the same plain resume after service returns. A pushed branch without a PR still needs local approval to open one. The publisher checks the existing branch and PR before any new write. If the first push was never confirmed and both the branch and PR are absent, the worker checks and reviews the same work on a fresh branch. Inspect the new preview and approve its new code. A confirmed branch that was later deleted stays deleted.
- If another change lands on the target branch while you wait to approve, leave the original checkout and worktree in place. Run `gettomo plugin run vercel-factory --resume 812` **without** `--approve`. With CLI 0.5.4 and Factory 0.2.0, the worker can reuse the edits on the new base, rerun checks and request independent review. Inspect the new commit and use only its new approval code. A conflict stops the refresh and preserves the original work.
- If the task, repository, target branch or original edits changed, inspect the branch and request a fresh review with a new task. Keep the original evidence. Do not delete a binding to force a retry.
- If a claim lapses, check the original runtime before retrying. The worker renews Board ownership every ten seconds. On a lost claim or worker exit, Orca stops the guarded provider and Paseo interrupts the matching active turn while the CLI is connected. Already completed edits remain in the worktree. While connected, the edit guard checks the lease and worker PID every 150 ms and discards late results. Host response time adds to this interval. If the stop is unconfirmed, the daemon disconnects, the turn changes, or the CLI itself is killed, inspect `gettomo tasks` and the original host for unfinished work before resuming the same Board task. The publisher checks ownership again before writing.

## Verify a build

From the GetTomo checkout, run `bun run --cwd plugins/vercel-factory test:e2e`. It uses a real local Board and Git, with simulated Orca, provider, and GitHub responses. Use `bun run --cwd plugins/vercel-factory pack:plugin` to create the local tarball.

## Move a Caffeine project

Finish any active Caffeine deliveries before switching the project. Keep their run records and PR links. GetTomo cannot resume a Caffeine run.

Choose the checkout, GitHub repository, base branch, and required check commands in the local configuration. Select separate builder and reviewer profiles with `gettomo list`. Test those checks from a fresh checkout. For GetTomo itself, use `develop` and `bun install --frozen-lockfile && bun run check`.

Assign one new task to GetTomo. Keep Caffeine available until you have verified publication and recovery on both hosts. GetTomo does not import Blueprints, benchmark results, or upgrade settings.
