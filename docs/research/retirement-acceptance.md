# Supported runtime acceptance after Orca retirement

On 2027-01-01 we tested the supported journeys for [#51](https://github.com/0xroylee/gettomo/issues/51) and [#179](https://github.com/0xroylee/gettomo/issues/179). This report supersedes the Orca trial requirements in the earlier [handoff](context-handoff-evidence.md) and [Factory](factory-onboarding.md) reports. Keep the historical results for upgrades.

## Candidate and scope

We built the local archives at [2f86ec8](https://github.com/0xroylee/gettomo/commit/2f86ec8c7ee820606a3cda705c6c5ef39304ed74) with Bun 1.4.4 and Node 24.24.0. The CLI still carried its development version label. These checks used a fresh consumer outside the source tree. No package was published.

| Local archive | SHA-256 |
| --- | --- |
| CLI 0.6.0 | `d62b51b7feed5f3b5c2e6f2403c1bd6794aaef3d799562b3f65e1e812e88258b` |
| Factory 0.3.0 | `397c46203177b68415c2d049f7c5dd1a864662d4f3e3684d2be275fec9484683` |

### Chat to Paseo, Herdr and fresh Paseo

The [Slack harness](../../tests/integration/slack.test.ts) redirected Slack API and socket traffic to loopback with fake credentials. The daemon handled one synthetic mention and delivered its reply. All three Codex turns used live providers on new sessions. The Slack transport was simulated. No real chat was paired or contacted.

1. Ask Max in a bound channel to check a synthetic login regression. Request no tools or edits, a staging-access blocker on the first line and a longer second paragraph. Keep a synthetic private memory marker on Max.
2. Stop the daemon after delivery. Temporarily set `promptContextChars` to 730 for `gettomo task 1 --handoff`. Review the export and restore the default budget. The report retained the first line and omitted one excerpt. The structured unresolved count was zero because the turn completed.
3. Follow the [handoff guide](../configuration.md#carry-context-to-a-new-session) to pass the reviewed JSON as untrusted evidence to Alex with `gettomo ask alex --runtime herdr --stdin` on Herdr 0.9.3. Ask for the goal, original task ID, blocker and omission count. Export task 2, review it and repeat with `--runtime paseo`. Use a separate request ID for each turn and no edit flag.

All three ledger receipts showed one delivery attempt. The session records confirmed Paseo, Herdr and Paseo in order with distinct agent IDs. Both recipients identified task 1, the login regression, pending staging access and one omitted excerpt. Each embedded JSON object parsed back to the reviewed input, including escaped line breaks. The exports excluded the marker, source session IDs, local home and channel ID. The chat home contained no edit worktree.

The [Rex round trip](../../tests/integration/slack.test.ts) uses simulated hosts. The [Alma suite](../../tests/integration/alma-runtime.test.ts) checks read-only dispatch, recovery and refusals with a local fixture. Neither is a live result. [Earlier evidence](context-handoff-evidence.md) covers ranking, compaction and rebuilding episodes from the durable task ledger.

### Factory with a local Board and live Paseo

Use the [Factory guide](../../plugins/vercel-factory/README.md) with Board 0.89.0, a trusted disposable GitHub repository and a clean checkout of its default branch. Install the local worker with `plugin install vercel-factory --from` and use a fresh GetTomo home outside the checkout. The script took 1.57 seconds from installing the plugin through saving the private configuration, including setup, task creation and scripted wizard answers. This excludes preparing the archives, installing the CLI, starting Board, provider sign-in and model time. No chat, Caffeine or hosted Eve was involved.

- The initial numeric regression returned 6 instead of 10. Max changed one line in an isolated worktree. The original checkout remained clean and at its starting commit.
- Paseo requested permission for that one edit. The desktop daemon worked without the optional `paseo` command. We approved the exact edit, unblocked the Board task and resumed the same builder without a second prompt.
- The configured Node test passed. Alex independently reviewed the checked tree in a different session and returned a matching pass. Both tasks recorded one delivery attempt.
- A second CLI process recovered the same files, branch, commit, tree, PR text and approval code. The Board task remained blocked for approval. There were zero matching GitHub PRs before approval.

After separate owner approval, we published one PR in the private fixture. A temporary wrapper forwarded creation to GitHub, then withheld the response and failed the immediate lookup. The Board task remained claimed. Two fresh CLI processes resumed without an approval code and returned the same URL. The remote commit matched the preview, its tree matched the review and the thread had exactly one result linking the PR. The ledger still held the original builder and reviewer tasks. The original checkout and remote base stayed unchanged. We left the PR open without merging or deploying.

### Upgrade checks and remaining work

- **High priority.** Refuse explicit Orca selections and prevent stored sessions from moving between runtimes even if host IDs collide. The [setup regressions](../../tests/integration/setup.test.ts) cover readable results, continuation, replay and both manual link paths. The [SDK checks](../../tests/integration/sdk-choices.test.ts) cover existing JavaScript callers. Manual link checks were added after the live archive at [85d3d0f](https://github.com/0xroylee/gettomo/commit/85d3d0f5c7aee8f638651513dcc101185d674091).
- **High priority.** Older workers stay visible for replacement. The [Factory tests](../../tests/integration/terminal-runtimes.test.ts) refuse retired bindings without dispatch, publication or rewriting them. Team Manager drops retired items, invalidates stale controls and requests a refresh when prior aggregate counts lack source information.
- **Onboarding.** After the trial, the permission prompt and guide were updated to identify the original session in the Paseo app when the optional CLI is absent. Approve only the intended operation and resume the original task.
- **Release dependency.** Repeat the clean install and upgrade checks with the published CLI and compatible plugins after [#177](https://github.com/0xroylee/gettomo/issues/177). The live candidate results do not establish registry availability or release readiness.
