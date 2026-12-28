# Slack investigation pilot

This standalone Bun app uses `@gettomo/sdk@0.3.0` and `gettomo@0.5.0` from npm. The SDK starts a team, looks up runs and resumes them through the installed CLI. This app owns Slack events, case IDs, delivery and feedback. It runs independently of the production chat bridge.

## Review one case locally

Use Bun 1.4.4+ on PATH, Node.js 20+ and npm. From the repository root run

```sh
cd examples/slack-dogfood
npm ci --workspaces=false --ignore-scripts
npm run review
```

The replay sends a sample owner DM, restarts the listener and delivers that event again. Look for two receipts for `DOG-001`, four completed tasks, one thread reply and one simulated rating in the daily report. The replay shows a scripted answer about the SDK imports in `docs/slack.md`. It doesn't read the guide or evaluate the model.

Run `npm run typecheck` and `npm test` for the full pilot checks. Slack's Web API and Socket Mode clients use a local HTTP and WebSocket server. Tests use temporary homes and remove them on exit. No tokens, provider quota or human ratings are involved.

Run `npm test -- -t SIGKILL` to check crash recovery. The tests kill only a temporary listener while the local Slack simulator holds a post. After restart and redelivery, the pilot makes no second post. Thread readback confirms an accepted reply. A reply that never reached the thread stays unconfirmed.

## Browser checks with e2e.com

After installing the pilot dependencies above, use Node.js 22.22.3+ on the 22.x line or 24.8.0+ and run these commands from `examples/slack-dogfood`.

```sh
cd ../../e2e
npm ci --workspaces=false --ignore-scripts
npm run slack
```

The [e2e.com web engine](https://e2e.com/docs/web) downloads Chromium on first use. The Socket Mode replay passes its actual reply blocks to a small simulated thread. Chromium opens the reply, checks the case and run IDs and all three feedback options, then clicks **Resolved**. The replay sends the selected action through the simulated socket and checks the daily report. This tests the pilot payload and callback locally. Slack's real UI, login and delivery still need a live run.

### Optional live browser run

1. Follow [First live case](#first-live-case) through listener startup with a fresh, explicit `DOGFOOD_HOME` and a disposable copy of this repository. Leave the DM empty. The browser will send the request.
2. In a separate terminal, set the same absolute `DOGFOOD_HOME`, `SLACK_TEAM_ID`, `SLACK_APP_ID` and `SLACK_OWNER_ID`. Keep the bot and app tokens in the listener terminal. Run `npm run live` from `e2e`.
3. Sign in as the test owner in Chromium and open the **GetTomo Pilot** DM in English. The test targets the DM in the listener's database. It sends one read-only question about inspecting a paused team run, opens the reply and checks the case and run IDs. Choose your own rating within two minutes when prompted. The test checks that the case and daily report reflect the feedback.

Live mode uses model quota. It refuses CI, mismatched pilot IDs and homes with existing cases. Retries are disabled. If a run stops after sending, inspect the original thread and case before trying again. Keep the ignored `e2e/.e2e/` directory private. Failure reports can include screen content.

## First live case

Only proceed when authorized to use Slack and the model. Use a separate development Slack app and a single owner. Sharing a Socket Mode app with the existing bridge can send events to the wrong listener.

1. In [Slack app settings](https://api.slack.com/apps), create a new app from the [pilot manifest](slack-manifest.yaml). Install it in the pilot workspace. It subscribes only to `message.im` and requests `im:history`, `im:write` and `chat:write`. Create an [app-level Socket Mode token](https://docs.slack.dev/apis/events-api/using-socket-mode/) with `connections:write`.
2. Start a trusted local Paseo daemon with a signed-in provider. Choose a disposable, non-sensitive checkout. The team is prompted to work read-only. Enforce actual access limits in the runtime. Slack can receive any text in the final answer.
3. Set the following environment variables in the listener process. Keep tokens in a secret manager. The command disables automatic .env loading.

| Variable | Value |
| --- | --- |
| `SLACK_APP_TOKEN`, `SLACK_BOT_TOKEN` | Tokens from that app installation |
| `SLACK_APP_ID`, `SLACK_TEAM_ID`, `SLACK_OWNER_ID` | Expected app, workspace and human Slack user IDs |
| `DOGFOOD_PROJECT` | Absolute checkout path |
| `DOGFOOD_HOST_ID`, `DOGFOOD_MODEL` | Use the `serverId` from `paseo daemon status --json` and an available provider/model ID from `./node_modules/.bin/gettomo models --runtime paseo` |
| `DOGFOOD_HOME` | Optional dedicated private directory outside the checkout. Defaults to `~/.local/state/gettomo-slack-dogfood` |
| `DOGFOOD_LIVE` | Set to `1` only for the listener or manual Slack readback |

4. Run `DOGFOOD_LIVE=1 npm start`. Missing settings are printed by name only. Wait for “Listening for owner investigations.” Send a top-level DM to the app from the configured owner account.

> investigate Check the SDK imports in docs/slack.md against the public package.

The listener records the case before acknowledging the event. It ignores edits, bots, thread replies and other users. The request after `investigate` can contain up to 4,000 characters. Only a completed Max assignment, Luna assignment and Alex synthesis qualify for delivery. The bot replies once in the original thread with the case ID and run ID. Long results show a preview. Choose **Resolved**, **Needs follow-up** or **Incorrect**. The first valid rating wins. A rating never launches more work.

Stop with Ctrl-C. Keep the home, checkout, Slack identity, runtime host and model unchanged across restarts. Run one listener per home.

To switch projects, stop the listener and set both `DOGFOOD_PROJECT` and a separate `DOGFOOD_HOME` for the new checkout. Reuse the original pair when returning. Case and run numbers are local to each home. Avoid running two listeners for the same Slack app.

## Review cases locally

From the example directory, use the same home for every command. The report groups cases by UTC creation date. It reflects the latest known outcomes, including late ratings. Omit the date for today.

```sh
npm run --silent report
npm run --silent report -- 2026-12-27
bun --no-env-file main.ts show DOG-001
```

Use the reported ID for each case. Check the run and task IDs, observed status changes, delivery timestamps and owner feedback. The daily summary counts redeliveries, held or unconfirmed cases, ratings, mean delivery latency and manual interventions. It runs on demand and sends nothing to Slack. Review incorrect and follow-up cases with the owner before changing the team.

- **Running** cases continue when you restart the listener with the original settings. Check progress with `bun --no-env-file main.ts show DOG-001`. Sending the same text as a new DM starts a new case.
- **Held** means the SDK needs attention, a completed run lacks the required evidence, or Slack rejected delivery. Resolve any permission request in Paseo first. Then use `bun --no-env-file main.ts resume DOG-001` to release the hold. The listener continues the same case and never grants permissions. A completed plan without synthesis stays held.
- **Unconfirmed** means the app recorded a send attempt without a usable receipt. After checking Slack, run `bun --no-env-file main.ts reconcile DOG-001` with live settings. It checks all available pages for one matching reply from the bot. Missing, duplicate or unreadable results stay unconfirmed. The pilot never automatically resends. A crash before the actual send can therefore leave a case undelivered.
- **Failed or cancelled** runs remain in the report. Submit a new request only if a new investigation is intended.

The SDK is polled, so brief intermediate states can be missed. Delivery latency uses the local confirmation time for ordinary replies and the original Slack timestamp for recovered ones. Interventions count successful manual releases and reconciliations. Provider spend and answer quality require separate evidence.

## Data handling

Before shortening a Slack reply, the pilot converts checkout paths to relative references such as `./src/app.ts:42`, abbreviates the user and pilot home directories, and masks common local paths outside the checkout. Public HTTP and HTTPS links and the original run result stay intact. This filter can miss unusual paths or sensitive text. Use a non-sensitive project.

`pilot.db` stores the binding, case metadata, message timestamps, observed task references, package pins and feedback. It keeps the request until the run ID is saved. A pending or held start can retain the request. The pilot log omits answer bodies, tokens and transcripts. GetTomo, the runtime and Slack have separate histories that can include the prompt and result. Keep the home private and outside version control. There is no automatic expiry. After reviewing a pilot, stop the listener and retire the dedicated home according to your retention policy. Removing it also removes local recovery and duplicate protection.

See the [pilot acceptance criteria](../../docs/specs/slack-dogfood.md) and [SDK guide](../../docs/sdk.md).
