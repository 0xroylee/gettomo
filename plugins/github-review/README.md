# Review public GitHub PRs in Slack

Send `/tomo prs 0xroylee/gettomo` to the existing GetTomo bot in its owner DM. Substitute another public `owner/repository` as needed. The command opens a consent card. No GitHub request is sent until **Allow this review** is pressed. **Deny** closes the card.

## Install

Use Bun 1.4.4 or later, npm and GetTomo 0.5.1 or later. Plugins run with your local account permissions. Install only code you trust. Pair your Slack bot before enabling the plugin.

```sh
npm install -g gettomo@latest
gettomo plugin install github-review
gettomo plugin enable github-review --channels slack
gettomo bridge start
```

If an older bridge is running, stop it before starting the new CLI in the same project.

## Install from a checkout

From the repository root with an existing paired Slack bot and an active GetTomo bridge, build the CLI and the separate plugin.

```sh
bun run --filter @gettomo/cli build
bun run --cwd plugins/github-review build
bun apps/cli/dist/gettomo.js plugin install github-review
bun apps/cli/dist/gettomo.js plugin enable github-review --channels slack
```

Run the updated bridge from the same project directory as your existing daemon. The plugin uses the existing Slack listener. It adds no model calls, SDK dependencies, or credentials. To turn it off, use `gettomo plugin disable github-review`.

## Reading the report

The card shows up to five PRs per page. Use **Next** and **Previous** to navigate cached results. The first read covers up to 100 open PRs. A larger result is marked as partial. Within each group the order comes from GitHub.

- **Candidate** means the inspected revision had passing CI, a current approval, a clean GitHub merge status and no visible branch restrictions. Verify code quality and current policy before merging.
- **Review** includes unknown or incomplete evidence, pending CI, missing current approvals, or rules that need checking. A missing check is never counted as a pass.
- **Hold** includes drafts, changes requested, failed checks, conflicts, and changed revisions.

A summary such as **3 passed, 2 skipped** counts the check runs GitHub reported for the reviewed commit. A workflow can skip jobs by design. The plugin cannot infer whether a skipped job was required, so skips do not count as passes or promote a PR to **Candidate**. Missing or incomplete records remain unverified.

**Refresh status** rechecks only the original repository and PR numbers, pinned to the original head and base commits. Once a revision changes, that PR requires a new review even if it returns to the earlier commit. Other PRs can still refresh. A known failure on the pinned commit remains a **Hold** when other CI evidence is missing.

**End review**, a worker restart or ten minutes from the consent card end access. The worker checks that its installation and Slack pairing are still active before each GitHub read. Disabling the plugin cannot recall an already dispatched request. An expired card cannot renew itself. Send the command again. The report remains in Slack.

## Inspect test evidence

Use the [checkout build](#install-from-a-checkout) for this feature. In the approved Slack report, choose the button for a PR, such as **Test evidence #42**. The worker reads GitHub Actions details only for the selected PR. **Back to review** returns to the cached list, and **End review** closes the review. Opening details does not extend the ten-minute grant.

The card summarizes one recent pull request workflow run for the selected head. Follow the links to inspect the attempt, jobs and steps on GitHub. Other workflows may have different results. Read the step status and revision separately.

- **Step passed** means GitHub recorded success for that step. A successful packaged CLI test alone tells you nothing about a separate Slack browser replay.
- **Step failed** identifies a failure in that step. Missing, skipped or cancelled results leave the test unverified.
- **Stale base** means the target branch tip differs from the base shown in the review. Start a new review before relying on the result.
- **Checkout unverified** means the available metadata cannot establish exactly what code the test executed. Even matching head and base hashes do not prove the checkout or the contents of a test script.

Test evidence never changes a PR’s review category, suppresses checks, starts a test or authorizes a merge.

## Scope and limits

This version sends anonymous HTTPS GET requests to fixed GitHub REST endpoints. It never follows redirects, downloads the checkout, reads the local GitHub CLI login, runs PR scripts, or writes to GitHub. It does not read private repos or privileged branch settings. No AI agent receives the report. An existing agent task retains its own approval requirements.

GitHub [limits anonymous requests](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api). Each PR needs several reads. Opening test evidence uses up to six more, including a fresh check of the branch tip. A scan stops starting requests after one minute, on rate limiting, or at scope expiry. Missing or incomplete evidence is marked. Review votes are a summary of returned records, not a branch policy evaluation. This report does not inspect source, unresolved discussions, or conflicts between multiple PRs.

## Verification

```sh
bun run --cwd plugins/github-review typecheck
bun run --cwd plugins/github-review test
bun run --cwd plugins/github-review test:e2e
bun run --cwd plugins/github-review pack:plugin
```

Tests intercept GitHub reads locally and exercise the built CLI, owner checks, consent, replay handling, and in-place Slack updates. Packaging writes the worker and manifest to a separate tarball under `dist/`.
