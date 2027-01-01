# Get your team's morning report

Team Manager sends a private report at 09:00 Hong Kong time. Your existing GetTomo bot asks which tasks to start. The plugin leaves existing team runs alone.

## Install

Team Manager 0.2.0 requires Bun 1.4.4 or later, npm and GetTomo 0.7.0 or later. Until both releases are on npm, build from the checkout as described below. Plugins run with your local account permissions. Install only code you trust.

```sh
npm install -g gettomo@latest
gettomo plugin install team-manager
gettomo plugin list
```

### Build from a checkout

Stop the bridge before replacing an older installation. From the repository root, build both the CLI and the plugin from the same checkout.

```sh
bun install --frozen-lockfile
bun run --filter @gettomo/cli build
npm ci --prefix plugins/team-manager --workspaces=false --ignore-scripts
npm --prefix plugins/team-manager run build
cli="$PWD/apps/cli/dist/gettomo.js"
bun "$cli" plugin list
```

If Team Manager is already installed, run `bun "$cli" plugin uninstall team-manager` first. Your local plugin data stays in place. The new version drops retired tasks and reminders when the bridge starts. Request a fresh report if an old button expires.

```sh
bun "$cli" plugin install team-manager --from "$PWD/plugins/team-manager/dist"
bun "$cli" plugin list
```

Installation leaves Team Manager disabled. Keep this shell open and use `bun "$cli"` in place of `gettomo` throughout the steps below, including `bun "$cli" bridge start`.

## Choose your private chats

Use a home with an existing `@engineering` team and at least one [paired bot](https://github.com/0xroylee/gettomo/blob/v0.5.1/README.md#chat-headquarters). The account paired with each selected bot can request work across projects. Choose only your own accounts.

Enabling the plugin lets the team leader's configured model process session titles and recent answers from your runtimes, including work started outside GetTomo. The model may use quota. Review the model's tool permissions first. Your runtime controls those permissions. Reports can include private project details. Protect the local plugin data directory.

From the trusted project you use for the bridge, select one or more destinations. Omit services you don't use. Discord is experimental. Run `export GETTOMO_EXPERIMENTAL=discord` before pairing or enabling Discord and keep it set when starting the bridge. If the bridge started without that setting, run `gettomo bridge stop` before the commands below.

```sh
gettomo plugin enable team-manager --channels slack,discord
gettomo bridge start
```

If an older CLI already runs the bridge, stop that bridge before starting the new build. Keep your machine awake and the bridge connected. The first scan after 09:00 can send today's report late. The plugin skips missed days and retries a destination that was offline before sending. If the service might have received a message, the plugin suppresses repeats. If delivery fails, request the report in a DM.

## Review and start work

Send `/tomo today` in a new DM to the primary bot. Use `/tomo today refresh` to replace the plan. Refresh invalidates replies to older plans across all selected services. On Discord, choose `/tomo` and enter `today` in the arguments field.

### Slack cards and Home

The morning DM and `/tomo today` show one priority at a time. The opening line gives its rank. Two short bullets explain the work and why it matters. Choose **Review** to see the agent’s latest reply with its paragraphs, links, lists and code formatting. **Priority 1 of 3** is the order for this briefing. **#5** is the stable task number for replies. Use **Next** and **Previous** to move through the same message. Browsing never approves work. Choosing **Mark reviewed**, deferring a task or successfully starting it advances the card. Open **Overview** or the Slack Home tab for the full summary, including results, categories and the remaining proposals. **One at a time** returns to the current priorities.

Slack pairs color with a label on each item. 🔴 marks a blocker, 🟠 a decision, 💬 a discussion, 🟢 proposed work, 🧪 a test candidate, 🚀 a release review and ✅ completed work. 💡 explains the priority. 📌 confirms a priority you set for the next plan. Colors do not change the ranking or approve a task.

When multiple new blockers arrive together, one Slack alert shows the first request. **Next** reveals the others without additional notifications. **Refresh list** returns to the first pending request from the latest scan, including requests that lost their Slack approval card. The manager tracks requests individually per destination. Reordering or answering some requests does not trigger a new reminder. For a linked Paseo task, it asks the Slack bridge which requests already have an actionable owner card. Those stay on the approval card. New questions and requests without verified coverage still get a runtime reminder. The next successful scan drops cleared blockers from new briefings. An offline source alone cannot clear them.

The overview highlights up to three priorities, each with a reason and a **Review** button. Active blockers come first, then your pinned priorities. When the remaining candidates outnumber the available slots, the team leader makes one additional comparison across projects. It can rank existing suggestions and explain why waiting matters. It cannot authorize work. If the comparison fails, you still see the highest-ranked decisions from the individual assessments. The full lists stay available.

**Since last plan** counts newly listed items and items whose source revision changed. See [Slack setup](https://github.com/0xroylee/gettomo/blob/v0.5.1/docs/slack.md#team-manager-in-slack) to enable Home on an existing app.

### Optional backup model

Team Manager normally asks the `@engineering` leader. To use an existing teammate when the leader reports an explicit quota limit, create `fallback.json` in `$GETTOMO_HOME/plugins/team-manager/data/`. Use the teammate name and exact provider/model from `gettomo list`.

```json
{"agent":"max","model":"codex/gpt-6.2-sol"}
```

The teammate receives the same assessment, ranking or discussion prompt, including project details and recent replies, using that model's quota. The teammate must still belong to the team and match the configured model. Remove the file to turn off new backup requests. The team leader and work dispatch settings stay unchanged.

Team Manager retries the primary on the next analysis after the stated reset time. For a recognized quota notice without a reset time it waits 15 minutes. An unfinished turn is collected on its original model. Timeouts, permission requests, refusals and ambiguous outcomes never trigger a second model. If neither model can answer, the report reuses matching revisions, shows new work under **Unassessed** and requires fresh release evidence.

### Review from the card

1. Open **Needs you** and choose **Open** for the latest reply. **Compare options** asks the active analysis model for advice and may use model quota. **Defer to Monday** hides the task until Monday in Hong Kong. **Mark reviewed** hides this revision. Resolve runtime permissions directly in the runtime.
2. In a priority card, choose **Review** and then **Start** to authorize one eligible task. To select up to ten tasks across pages, open **Overview** and then **Ready**. Review the selected titles, then choose **Start selected** to authorize those tasks. The plugin checks each source again and shows the run numbers or a reason for skipping work.
3. Open **Test**, **Release** or **Done** to inspect results. Empty groups have no button. A test candidate comes from the agent's report. The release group requires verified evidence and has no deployment action.

Navigation updates the same message. Return to **Overview** or reopen **Home** to read the saved plan. Changes made in other chats appear the next time you open it. **Refresh plan** rescans the sources, can use model quota and replaces the plan across chats. Ask for a new report if an old button has expired after an upgrade.

### Optional seven-day baseline

To opt in, put a new `baseline.json` in the plugin's private data directory before enabling the plugin. Set `start` to the first Hong Kong date, for example `{"start":"2026-12-28"}`. Keep a copy of a previous baseline before starting another one.

On the Slack overview, choose **Log today** at the end of the day or **Log yesterday** the following morning. Count each time you opened an agent or runtime outside GetTomo to check progress. Choose whether you understood the day's priorities within three minutes. **Not sure** excludes that day from the time measure. **Results** lets you correct an entry through the day after the seven-day window. Send `/tomo today baseline` to view saved results later.

The plugin counts days when Slack acknowledged the scheduled report and team runs that returned a run ID. Neither proves a person read a message or completed a task. It uses your answers for the average number of manual checks and the three-minute measure. Missing days are excluded. It does not monitor windows, collect screen activity or send extra reminders.

Temporary GetTomo checkouts matching `/tmp/gettomo-<name>-<six characters>/checkout` or the macOS `/private/tmp` equivalent appear separately under **Test workspaces**. You can inspect their results without having them fill the priority list or trigger blocker alerts. They do not enter automatic model assessment or **Start all ready work**. Ordinary repositories outside this pattern are unaffected.

### Text replies on every service

Reply to the report itself. Use the item numbers in your report.

- `Discuss 1 What are the trade-offs?` asks the leader for advice.
- `Start 1 and 2. Defer 3 until next week.` starts eligible items and hides item 3 until Monday in Hong Kong.
- `Start all ready work` covers all pages. Check each page before starting work.
- `Prioritize 2` moves the item up in its section on the next plan.
- `Reviewed 1` hides this version of the item.
- `Page 2` opens the next page.

A starting instruction creates a team run in the original project. It never grants tool permissions or publishes a release. Inspect the reported run with `gettomo run show <id>`. If the original runtime differs from the bridge runtime, use `gettomo run step <id> --runtime <name>` on the original host to advance it. Check existing runs before retrying an uncertain start.

## Check coverage

The plugin reads recent results from the past 24 hours and carries unresolved decisions forward. It checks for blockers about once a minute. A repeated blocker stays quiet until the source clears it. Offline sources appear under partial coverage.

Paseo supplies agent state, latest replies, schedules, queues and background jobs. Herdr and Rex supply the structured metadata their local commands expose. Terminal screens stay private. A session with no verified execution host can appear for discussion. It cannot start work through the plugin.

A release candidate needs a matching GitHub repository, an open approved pull request and passing required checks. The plugin uses the signed-in GitHub CLI for this check. Review the release separately and follow the project's deployment process.

## Disable or remove the plugin

```sh
gettomo plugin disable team-manager
gettomo plugin uninstall team-manager
```

Disabling stops routing and ends the Worker. Previously authorized team runs can continue. Uninstall keeps decision history in `$GETTOMO_HOME/plugins/team-manager/data`. Run enable again with the selected channels after replacing a bot pairing.
