# When a GitHub Actions result answers a review question

**Design proposal for [#139](https://github.com/0xroylee/gettomo/issues/139).** Before requesting a local test, check whether an existing GitHub Actions result answers the same question on the same revision. Skip a repeat only when the checkout, command and outcome are verified.

The [GitHub Review plugin](../../plugins/github-review/README.md#inspect-test-evidence) stays read-only. Its current card shows observations. The proposed decisions below would guide the reviewer without changing Candidate, Review or Hold.

## What the reviewer sees

The owner opens **Test evidence** for a PR in the existing Slack review. Start with three independent questions for GetTomo. Other repositories need their own reviewed list. Never infer the list from PR text or step names.

| Question | Expected evidence in GetTomo | What a pass leaves open |
| --- | --- | --- |
| Do the installed CLI and SDK work together? | Packaged consumer journeys via `bun run test:e2e` | Slack delivery and browser interaction |
| Does the Slack pilot handle simulated delivery? | Standalone pilot tests under `examples/slack-dogfood` | Chromium replay and live Slack |
| Can the pilot user select **Resolved** on the rendered feedback card? | The separate Chromium replay via `npm --prefix e2e run slack` | Live Slack and controls in other plugins |

These checks have different scopes. See the [consumer and browser guide](../testing.md#cli-and-sdk-journeys-with-e2ecom), [CI workflow](../../.github/workflows/ci.yml) and [runner scripts](../../e2e/package.json). Ask about browser interaction only when it affects the review. For example, if the pilot feedback layout changes, the [Chromium replay](../../e2e/slack.e2e.ts) opens the thread, checks that the feedback buttons are visible and selects **Resolved**. The [pilot fixture](../../examples/slack-dogfood/pilot.test.ts) checks that the selection was saved. Approval buttons in GitHub Review need separate evidence.

### Two cases from GetTomo

**The base changed while CI ran.** On 31 December 2026, [PR #186](https://github.com/0xroylee/gettomo/pull/186) had head `887fdaeb`. [Run 52904500473, attempt 1](https://github.com/0xroylee/gettomo/actions/runs/52904500473/attempts/1) was associated with that head and base `9b6f51b7`. The proposed merge commit was `7922c455`. Before the two steps below finished, [#184](https://github.com/0xroylee/gettomo/pull/184) moved `develop` to `a94812e2`. The [actual merge](https://github.com/0xroylee/gettomo/commit/f59c49c211feffc436921a0275234e34d0066871) used that newer base.

| Requested check on the updated merge | What the earlier `CI / verify` job shows | Proposed reviewer guidance |
| --- | --- | --- |
| Packaged CLI and SDK | [Step 9 passed](https://github.com/0xroylee/gettomo/actions/runs/52904500473/job/163787026188#step:9:1) | **Unverified** · The base moved. Check CI on the updated merge before asking for a local run. |
| Simulated Slack delivery | [Step 10 passed](https://github.com/0xroylee/gettomo/actions/runs/52904500473/job/163787026188#step:10:1) | **Unverified** · The same revision gap applies. |
| Pilot **Resolved** interaction, if requested | Neither step establishes browser interaction. | **Unverified** · Look for the pilot browser replay if the feedback control changed. |

**The PR association is missing.** [PR #183](https://github.com/0xroylee/gettomo/pull/183) had head `514627b1` and base `30ac71ce`. The [consumer step](https://github.com/0xroylee/gettomo/actions/runs/52897338764/job/163763621881#step:9:1) passed. After merge, the [run record](https://api.github.com/repos/0xroylee/gettomo/actions/runs/52897338764/attempts/1) returned an empty `pull_requests` list. The card can show that observation. The missing association prevents a fresh coverage decision.

For a current review with a verified consumer pass, the recommendation would read as follows.

> **Already covered** · Packaged CLI and SDK passed on this revision. Skip the duplicate request.

Keep the run and step links visible. Leave the Slack and Chromium decisions independent.

## How to decide

1. **Pin the question.** Keep repository, PR number, head SHA, target branch, base SHA, intended checkout (head or merge), suite, execution mode and required matrix entries. Use full SHAs for comparison. Display short hashes with the observation time.
2. **Identify one run.** Reuse the plugin’s latest pull request run lookup. Require a unique association to the pinned repository, PR, head and base. Record workflow ID and path, run ID and attempt. The selected workflow must match the requested check. If the evidence is from another workflow, explain which workflow is missing. Never fill gaps from a prior attempt.
3. **Identify the execution.** Read the [jobs for that attempt](https://docs.github.com/en/rest/actions/workflow-jobs#list-jobs-for-a-workflow-run-attempt). Match run, attempt and head on every job. Record job ID, matrix entry, step number, name, status and conclusion. Link to the attempt and the individual step. Keep separate results for each required matrix entry. A missing shard prevents an overall pass.
4. **Prove what ran.** A [pull request checkout can use the merge ref](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#how-the-merge-branch-affects-your-workflow). Verify the intended head or the exact test merge SHA with ordered parents `[base, head]`. Matching parents alone cannot establish the checkout. Check the command, relevant script version, test selection and environment against the question. A renamed step, an ignored failure or an empty test selection cannot prove a pass.
5. **Recheck freshness.** Before showing a reusable result, re-read the run and attempt, PR revision and target tip within the existing request budget. Invalidate the review for that PR on a changed revision, including a changed merge SHA for merge checks. Require a fresh review even if the old revision returns. A rerun on the same revision discards earlier evidence and requires a new evaluation. Cached pages are dated snapshots.
6. **Report one decision per check.** Put failures and gaps first, then passes. If the card cannot fit every item, show the omitted count and a link. Never hide unresolved checks behind a summary of passes.

| Decision | Required evidence | Next action |
| --- | --- | --- |
| **Failed** | A required test command failed on the verified revision. A failed setup step or multi-command step alone cannot identify which test failed. | Link the failure. Explain what needs investigation. A repeat alone does not demonstrate a fix. |
| **Already covered** | All required executions match and the step, job and run succeeded. The exact checkout and suite are confirmed. | Omit only the suggestion to ask for that same local test. Preserve any independent review or required CI check. |
| **Unverified** | Any other case, including stale, skipped, cancelled, pending, incomplete, ambiguous, inaccessible or rate-limited evidence. | Name the missing fact. For pending CI, wait. For inaccessible evidence, inspect the existing run if permitted. For a genuinely missing test, explain what its result would change. |

Keep an observed failure visible when other evidence is incomplete. If its revision cannot be established, label it as an observation alongside **Unverified**. Do not attribute an old failure to the current code.

## What the plugin can prove today

The [current reader](../../plugins/github-review/src/github.ts) sees job and step metadata. It cannot verify the checked-out tree or the command behind a display name. **Keep automatic suppression off for metadata alone.** The existing [evidence cases](../../plugins/github-review/test/evidence.test.ts) deliberately protect this boundary.

For the first phase, the owner can inspect the linked checkout and execution details on GitHub and apply the decision table manually. If the evidence shows exactly which commit and command ran, record the decision in the review notes with the links and observation time. Record an owner-confirmed match separately from a machine-verified match in the evaluation. Without proof, leave the row unverified. Before automating suppression, require a trusted record binding the tested commit and suite definition to that run, attempt, job and step. A PR-controlled name or success message cannot supply that guarantee.

The six reads already have specific purposes. List candidate runs, read the selected attempt’s jobs, inspect the pinned merge commit when present, relist runs to detect a rerun, refresh the PR, then read the target branch tip. A page limit or failed refresh leaves the corresponding claim unverified. Do not spend additional requests trying to prove it.

Keep the [plugin boundary](../specs/plugins.md) and existing owner consent. Use the same public repository, selected PR, anonymous GET endpoints, six-read detail budget, one-minute scan limit and ten-minute grant. Recheck the binding before each read. A denial, expiry, unpairing or worker restart ends access. No downloading logs or code, reading local credentials, starting CI, executing tests, approving, merging or deploying. No new core dependencies, services or runners.

## Compare against the current review

Replay the same saved review cases with the current evidence card and the proposed table. Freeze the requested checks, revisions and evidence first. Have a reviewer independently label which checks are satisfied, failed or missing. Count actual approval prompts and local repeats separately from recommendations. Exclude the initial GitHub read consent from duplicate test approvals.

| Case | Expected decision | Duplicate request to omit |
| --- | --- | --- |
| Exact consumer pass, including verified checkout and command | Already covered | Consumer only |
| Consumer and simulated Slack pass with proof, browser replay absent | Two covered, Chromium unverified | Consumer and simulated Slack only |
| Similar name, unrelated green job or checkout unknown | Unverified | None |
| Required step fails, another shard is absent | Failed and missing shard visible | None |
| Earlier pass, latest attempt cancelled or skipped | Unverified | None |
| Head, base or merge changes during the read | Invalidate and review again | None |
| Missing association, partial page, timeout or denied access | Unverified | None |

For a worked comparison, assume a reviewer would ask for every listed check once. In the first case the request count drops from one to zero. In the second it drops from three to one, with Chromium still visible. This gives three fewer **recommendations** across four requested checks. Actual approvals and local runs saved remain unmeasured.

For each case and each version of the card, record the requested check, decision, supporting link, duplicate approval count, duplicate local execution count, missed failures, hidden gaps and unsupported coverage claims. Count a request as redundant only when independent review confirmed matching evidence was already available at the decision time. Compare counts on the same cases. Require zero missed failures, zero hidden gaps and zero unsupported coverage claims before considering automation. If no duplicates are avoided, retain the current card.

For a material gap that persists, evaluate a separately authorized GitHub-hosted job first. Only consider existing local isolation if hosted execution cannot answer the question. Runner setup and a new test plugin are out of scope.
