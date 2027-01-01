# First-time Factory setup on Paseo and Orca

[Issue #179](https://github.com/0xroylee/gettomo/issues/179) remains open. On 2027-01-01 both clean installs reached an assigned, unclaimed Board task. **Neither install dispatched a builder or published a PR.** The [Factory guide](../../plugins/vercel-factory/README.md) targets published CLI 0.6.0 and Factory 0.2.0. The [#177](https://github.com/0xroylee/gettomo/issues/177) release trial is pending.

## Clean installs

The trials used Bun 1.4.4, Node 24.24.0 and Board 0.89.0 outside the GetTomo source checkout. Each had a fresh home, local Board and disposable Git repository. No Caffeine, hosted Eve or chat pairing was used. Times cover plugin installation through verification of saved settings and task state. They exclude CLI and Board installation, sign-in and human reading time. Both runs supplied all answers automatically with no manual retries.

| Host selected | Elapsed | What worked | Blocker |
| --- | --- | --- | --- |
| Paseo | 2.7 s | The wizard reported a reachable local daemon. The roster, assignment and private configuration were saved. | The example GitHub remote was only a mapping fixture. A real disposable origin and approved provider and GitHub trial are still needed. |
| Orca | 2.0 s | Roster setup succeeded silently. The Factory wizard reported the missing local launcher and reminded the user to register the checkout. | Install the Orca CLI and verify registration before dispatch. Provider and GitHub checks are also pending. |

To reproduce the setup boundary, follow [Install with GetTomo](../../plugins/vercel-factory/README.md#install-with-gettomo) and [Assign work](../../plugins/vercel-factory/README.md#assign-work) through step 3. Use separate homes and Board directories per host.

1. Commit a `login.mjs` exporting `login` that returns false and a `login.test.mjs` asserting it returns true. On `main` with a GitHub-shaped `origin`, confirm `node --test` exits 1 with `ERR_ASSERTION`. Record HEAD and status.
2. Install Factory, verify `plugin list` and start the local Board. From the repository run `gettomo setup --yes --runtime paseo --model codex/gpt-6.2-sol` or substitute `orca`. Check `gettomo list --json` for Max and Alex.
3. Run `vb tasks create engineering 'Fix the failing login regression test.' --for gettomo --json`. Supply `task.task.owner`, `engineering`, `max`, `alex`, `node --test` and `yes` to `gettomo plugin setup vercel-factory --json`.
4. Both runs returned `saved`. The mode-`0600` configuration matched the repository, base, builder, reviewer and check. `vb read <task.id> --json` showed `ready`. HEAD and clean status were unchanged. Stop here with a placeholder remote.

## Restart coverage

At [`0e8b7ea`](https://github.com/0xroylee/gettomo/commit/0e8b7ea171f83bd22d45fa4c671751790547e95c), [source verification](../../plugins/vercel-factory/README.md#verify-a-build) passed two lease tests and 35 Board integration tests with 1,441 integration assertions. These use local Board and Git with simulated hosts, providers and GitHub. Repair after a failed check is a separate fixture from the two clean installs.

A disposable copy of the integration suite also ran the [Paseo permission case](https://github.com/0xroylee/gettomo/blob/0e8b7ea171f83bd22d45fa4c671751790547e95c/tests/integration/terminal-runtimes.test.ts#L1889) and [Orca restart case](https://github.com/0xroylee/gettomo/blob/0e8b7ea171f83bd22d45fa4c671751790547e95c/tests/integration/terminal-runtimes.test.ts#L2770) with the published CLI JavaScript substituted for the build and rebuilding disabled. The local worker matched the published worker byte for byte (SHA-256 `fdee5feb2a081b0e8bdad990e0ed621c9b13723ca723629eb41e6495120902b3`). Both passed, with 198 assertions. Each case used a separate reviewer session that saw the correction. Resuming before approval recovered the preview with zero PRs. After interrupted creation, recovery found one matching PR and one link on the original Board thread without repeating the build.

A second run against the published CLI added two assertions to the disposable Orca fixture. Running `grep -q 'WRITE fixed'` on the committed `a.txt` failed before dispatch. The reviewer prompt included `Review candidate <tree>` with the exact tree shown for approval. Both host cases passed again.

The [repository integration suite](../../tests/integration/terminal-runtimes.test.ts) now includes those Orca assertions. It records the Git tree inside each successful check and compares the tree from initial verification and the tree from the final check with the candidate named to the independent reviewer, the approval preview and the simulated PR head. It also verifies that the original HEAD and local edits are intact before approval and after recovery. The Paseo permission case already checks the failing baseline, independent review of the exact candidate and the matching PR tree.

To rerun both cases from the repository root, install the dependencies via [Install from source](../../plugins/vercel-factory/README.md#install-from-source) and run the following commands. The tests build the CLI from the current checkout and start their own local Board. The host daemons or launchers, providers and GitHub are simulated.

```sh
bun run --cwd plugins/vercel-factory build
GETTOMO_TEST_FACTORY=1 bun test --timeout 120000 \
  -t 'Board factory (setup on Paseo resumes permission and recovers one reviewed PR|delivers the reviewed change once across restarts)' \
  ./tests/integration/terminal-runtimes.test.ts
```

## Priorities

1. **Preserve the Orca warning in the release.** A separate clean-home repeat of step 2 confirmed that published CLI 0.6.0 saved the roster silently. The local archive included [the fix](https://github.com/0xroylee/gettomo/commit/e29b54021a3b22de18f843158aa0dfb161fcdb5f) and printed “Install the Orca CLI and register this project in Orca before sending work.” Repeat with the released CLI and require the warning before assignment while preserving offline roster creation.
2. **Keep setup separate from dispatch.** Steps 2 and 3 of the guide already explain launcher requirements and the save-only boundary. Repeat the placeholder-remote trial on release and require a private save with the task still `ready` and the checkout unchanged. No additional wizard defect was demonstrated.

For each live trial use a synchronized disposable GitHub repository, reproduce the failing test and follow [the recovery steps](../../plugins/vercel-factory/README.md#resume-a-task). Record elapsed time, manual actions, one implementation, passing checks, the independent review of the tested tree and unchanged original checkout. Restart before approval and verify zero PRs. After owner approval and PR creation, restart again and verify one matching PR and one result on the original thread. Leave the PR unmerged and undeployed.
