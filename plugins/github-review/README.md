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

**Refresh status** rechecks only the original repository and PR numbers, pinned to the original head and base commits. Once a revision changes, that PR requires a new review even if it returns to the earlier commit. Other PRs can still refresh. A known failure on the pinned commit remains a **Hold** when other CI evidence is missing.

**End review**, a worker restart or ten minutes from the consent card end access. The worker checks that its installation and Slack pairing are still active before each GitHub read. Disabling the plugin cannot recall an already dispatched request. An expired card cannot renew itself. Send the command again. The report remains in Slack.

## Scope and limits

This version sends anonymous HTTPS GET requests to fixed GitHub REST endpoints. It never follows redirects, downloads the checkout, reads the local GitHub CLI login, runs PR scripts, or writes to GitHub. It does not read private repos or privileged branch settings. No AI agent receives the report. An existing agent task retains its own approval requirements.

GitHub [limits anonymous requests](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api). Each PR needs several reads. A scan stops starting requests after one minute, on rate limiting, or at scope expiry. Missing or incomplete evidence is marked. Review votes are a summary of returned records, not a branch policy evaluation. This report does not inspect source, unresolved discussions, or conflicts between multiple PRs.

## Verification

```sh
bun run --cwd plugins/github-review typecheck
bun run --cwd plugins/github-review test
bun run --cwd plugins/github-review test:e2e
bun run --cwd plugins/github-review pack:plugin
```

Tests intercept GitHub reads locally and exercise the built CLI, owner checks, consent, replay handling, and in-place Slack updates. Packaging writes the worker and manifest to a separate tarball under `dist/`.
