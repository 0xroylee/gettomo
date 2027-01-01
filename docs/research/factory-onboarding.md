# First-time Factory setup on local Paseo

The [live trial](retirement-acceptance.md#factory-with-a-local-board-and-live-paseo) used Factory 0.3.0 and a CLI built from source. A separate reviewer approved the tested tree. After the owner authorized publication, GitHub created one PR. Two resumes recovered the same URL and the original Board thread contained one result link. [See how to recover a PR](../case-studies.md#recover-a-reviewed-pull-request).

[Issue #179](https://github.com/0xroylee/gettomo/issues/179) still requires a repeat with published packages after [#177](https://github.com/0xroylee/gettomo/issues/177) and the compatible Factory release. For current setup, follow the [Factory guide](../../plugins/vercel-factory/README.md).

## Clean installs

On 2027-01-01 both original installs with CLI 0.6.0 and Factory 0.2.0 stopped at an assigned, unclaimed Board task. Neither dispatched a builder or published a PR. These measurements predate Orca retirement.

The trials used Bun 1.4.4, Node 24.24.0 and Board 0.89.0 outside the GetTomo source checkout. Each had a fresh home, local Board and disposable Git repository. No Caffeine, hosted Eve or chat pairing was used. Times cover plugin installation through verification of saved settings and task state. They exclude CLI and Board installation, sign-in and human reading time. Both runs supplied all answers automatically with no manual retries.

| Host selected | Elapsed | What worked | Blocker |
| --- | --- | --- | --- |
| Paseo | 2.7 s | The wizard reported a reachable local daemon. The roster, assignment and private configuration were saved. | The example GitHub remote was only a mapping fixture. This setup could not test publication. |
| Orca | 2.0 s | Roster setup succeeded silently. The Factory wizard reported the missing local launcher and reminded the user to register the checkout. | No live Orca dispatch took place. Factory now rejects this runtime. |

The following steps reproduce the setup boundary with the [0.6.0 guide](https://github.com/0xroylee/gettomo/blob/v0.6.0/plugins/vercel-factory/README.md#assign-work) on Paseo. The original trials used separate homes and Board directories per host.

1. Commit a `login.mjs` exporting `login` that returns false and a `login.test.mjs` asserting it returns true. On `main` with a GitHub-shaped `origin`, confirm `node --test` exits 1 with `ERR_ASSERTION`. Record HEAD and status.
2. Install Factory, verify `plugin list` and start the local Board. From the repository run `gettomo setup --yes --runtime paseo --model codex/gpt-6.2-sol`. Check `gettomo list --json` for Max and Alex.
3. Run `vb tasks create engineering 'Fix the failing login regression test.' --for gettomo --json`. Supply `task.task.owner`, `engineering`, `max`, `alex`, `node --test` and `yes` to `gettomo plugin setup vercel-factory --json`.
4. Both runs returned `saved`. The mode-`0600` configuration matched the repository, base, builder, reviewer and check. `vb read <task.id> --json` showed `ready`. HEAD and clean status were unchanged. Stop here with a placeholder remote.

## Restart coverage

At [`0e8b7ea`](https://github.com/0xroylee/gettomo/commit/0e8b7ea171f83bd22d45fa4c671751790547e95c), [source verification](../../plugins/vercel-factory/README.md#verify-a-build) passed two lease tests and 35 Board integration tests with 1,441 integration assertions. These use local Board and Git with simulated hosts, providers and GitHub. Repair after a failed check is a separate fixture from the two clean installs.

A disposable copy of the integration suite also ran the [Paseo permission case](https://github.com/0xroylee/gettomo/blob/0e8b7ea171f83bd22d45fa4c671751790547e95c/tests/integration/terminal-runtimes.test.ts#L1889) and [Orca restart case](https://github.com/0xroylee/gettomo/blob/0e8b7ea171f83bd22d45fa4c671751790547e95c/tests/integration/terminal-runtimes.test.ts#L2770) with the published CLI JavaScript substituted for the build and rebuilding disabled. The local worker matched the published worker byte for byte (SHA-256 `fdee5feb2a081b0e8bdad990e0ed621c9b13723ca723629eb41e6495120902b3`). Both passed, with 198 assertions. Each case used a separate reviewer session that saw the correction. Resuming before approval recovered the preview with zero PRs. After interrupted creation, recovery found one matching PR and one link on the original Board thread without repeating the build.

A second run against the published CLI added two assertions to the disposable Orca fixture. Running `grep -q 'WRITE fixed'` on the committed `a.txt` failed before dispatch. The reviewer prompt included `Review candidate <tree>` with the exact tree shown for approval. Both host cases passed again.

## Current restart coverage on Paseo

The [repository integration suite](../../tests/integration/terminal-runtimes.test.ts) carries the same assertions forward on simulated Paseo. It records the Git tree inside each successful check and compares the tree from initial verification and the tree from the final check with the candidate named to the independent reviewer, the approval preview and the simulated PR head. It also verifies that the original HEAD and local edits are intact before approval and after recovery. The Paseo permission case already checks the failing baseline, independent review of the exact candidate and the matching PR tree.

To rerun both cases from the repository root, install the dependencies via [Install from source](../../plugins/vercel-factory/README.md#install-from-source) and run the following commands. The tests build the CLI from the current checkout and start their own local Board. The host daemons or launchers, providers and GitHub are simulated.

```sh
bun run --cwd plugins/vercel-factory build
GETTOMO_TEST_FACTORY=1 bun test --timeout 120000 \
  -t 'Board factory (setup on Paseo resumes permission and recovers one reviewed PR|delivers the reviewed change once across restarts)' \
  ./tests/integration/terminal-runtimes.test.ts
```

## Checks for the next published packages

1. Verify a clean install with a fresh home. Saving settings should leave the task `ready` and the checkout unchanged. Older Factory installations should remain visible for replacement. A retired Orca binding must stay unchanged without dispatch or publication.
2. Use a synchronized disposable GitHub repository for the live Paseo trial. Record setup time and manual actions. Reproduce a failing test and verify one implementation, passing checks and independent review of the tested tree. Check that the original checkout stays unchanged.
3. [Resume the task](../../plugins/vercel-factory/README.md#resume-a-task) before approval and verify zero matching PRs. Only after separate owner approval, interrupt the acknowledgement after PR creation. Resume twice and verify one PR at the reviewed tree and one result on the original Board thread. Leave the PR open without merging or deploying.
