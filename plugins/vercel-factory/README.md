# Run one Vercel Board task locally

Use GetTomo to fix a bug on Paseo or Orca. A second teammate reviews the tested change. You approve publication from the terminal. The plugin returns the verified GitHub PR to the Board thread and leaves merging to you.

## Install from source

Use Bun 1.4.4 or later, Node.js 24, Git, and a signed-in GitHub CLI. Start your local runtime and sign in to your coding provider. For Orca, register the project in Orca first. Use a trusted repository and trusted checks. A worktree separates edits, but agent tools and checks run with your local permissions.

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

## Assign work

1. In a separate terminal, run the built Board CLI from the GetTomo checkout. Keep the server running.

   ```sh
   plugins/vercel-factory/node_modules/.bin/vb serve --no-inspect --no-open --dir "$HOME/.gettomo-board"
   ```

2. In the original terminal, change to your target repository. Start at the current tip of the remote base branch. Keep the GetTomo home outside the checkout.

   ```sh
   export BOARD_URL=http://127.0.0.1:4100/api/board
   "$GETTOMO_CLI" setup
   "$GETTOMO_CLI" list
   vb tasks create engineering 'Fix the failing login regression test.' --for gettomo --json
   ```

   Copy the task ID and the value of `task.owner`. Use two different teammates from the roster. The setup example uses Max to build and Alex to review.

3. Save the configuration below as `$GETTOMO_HOME/plugins/vercel-factory/data/config.json`. Replace the owner, repository, absolute checkout path, base, and check command. Use one GetTomo home per Board and project. Run only checks that work in a fresh worktree.

   ```json
   {
     "url": "http://127.0.0.1:4100/api/board",
     "owner": "local:user:ada",
     "channel": "engineering",
     "checkout": "/Users/ada/web",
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

   The worker records its start in the task thread. GetTomo creates an isolated worktree and runs the checks on the proposed commit. A separate session receives the full diff as data. Diffs over 192 KiB stop the review. After a pass, the worker blocks the task on Board and prints the changed files, commit, and approval command locally.

5. Inspect the commit with the printed `git show` command. To publish, run the printed command with your own task ID and code.

   ```sh
   "$GETTOMO_CLI" plugin run vercel-factory --resume 812 --approve <code>
   ```

   GetTomo rechecks the candidate and destination before publishing. It posts the link as an internal Board reply. It never merges or deploys.

## Resume a task

Use the original checkout, host, GetTomo home, and Board account. Keep the task ID separate from the local teammate task numbers.

- For a lost preview, run `gettomo plugin run vercel-factory --resume 812` with the Board task ID.
- For a permission pause, resolve it in the runtime and inspect `gettomo tasks`. Collect the local reply with `gettomo resume <local-task>`. For a blocked task that needs input, run `vb tasks unblock 812` before resuming the plugin.
- If publication stops after a push or PR creation, repeat the original approval command. The publisher checks the existing branch and PR before any new write.
- If the task, checkout, base, or reviewed change has changed, inspect the branch and request a fresh review with a new task. Keep the original evidence. Do not delete a binding to force a retry.
- If a claim lapses, check the original runtime before retrying. An agent that already started can outlive a CLI process. The plugin checks ownership again before publishing.

## Verify a build

From the GetTomo checkout, run `bun run --cwd plugins/vercel-factory test:e2e`. It uses a real local Board and Git, with simulated Orca, provider, and GitHub responses. Use `bun run --cwd plugins/vercel-factory pack:plugin` to create the local tarball.

## Move a Caffeine project

Finish any active Caffeine deliveries before switching the project. Keep their run records and PR links. GetTomo cannot resume a Caffeine run.

Choose the checkout, GitHub repository, base branch, and required check commands in the local configuration. Select separate builder and reviewer profiles with `gettomo list`. Test those checks from a fresh checkout. For GetTomo itself, use `develop` and `bun install --frozen-lockfile && bun run check`.

Assign one new task to GetTomo. Keep Caffeine available until you have verified publication and recovery on both hosts. GetTomo does not import Blueprints, benchmark results, or upgrade settings.
