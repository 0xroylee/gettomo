# Monitor a deployment or check

A monitor runs one deterministic check repeatedly until it gets a final result or reaches its deadline. The local [chat bridge](coordinator.md) runs checks independently of agent sessions, even when runtime scans fail. No model is involved. Use the CLI or a paired Slack DM to see results.

```sh
gettomo monitor add github-run octo-org/app 123456 --title "Release" --interval 60 --lifetime 7200
gettomo bridge start
gettomo monitor list --json
gettomo monitor show 1
gettomo monitor stop 1
```

Use the number from the returned ID, such as `#m1`. Within one store, monitor IDs increase and are never reused, even after a row is removed. Add saves immediately, even with the bridge stopped. The lifetime starts at creation. The first check is due immediately. If a pre-launch read fails, the bridge retries in about a second. After a saved result, the interval runs from check completion. If the result cannot be saved, the bridge waits at least one interval from launch before checking it again, even if the row temporarily disappears from the list. This wait is kept in memory and ends at the deadline if it comes first. A restart resumes the stored schedule and may check again sooner. Stopping a monitor prevents further checks and discards any late result.

GetTomo guarantees at most one check per monitor within a running bridge. If the bridge is abruptly killed, GetTomo does not stop a check left behind or enforce its timeout. That check may overlap one rerun after restart. Checks must therefore be read-only and safe to repeat.

All commands accept `--json`. On add, use `--task 42` to record the requesting task and `--request-id release-42` to retry the same request. Choose your own key outside the reserved `leader:` and `slack:` prefixes. Reusing a request ID fails if the normalized inputs differ. Two otherwise identical requests whose titles differ only after character 120 count as the same request. Manually changing the stored `request_id` can cause a retry to create another monitor. The JSON record includes the latest text and check time, consecutive errors, deadline, revision and timestamps. Each change advances the revision. A final result sets `endedAt` and freezes the record.

## Ask a team leader

In a DM that targets a team, try “Tell me when GitHub deployment 42 in octo-org/app finishes.” From the CLI, run `gettomo ask @engineering "Tell me when GitHub deployment 42 in octo-org/app finishes"`. Direct teammate requests cannot start monitors. If the number is missing, the leader should ask you or have a member find it first.

The leader can answer “I’ll watch deployment 42.” and end the reply with this plan.

````text
```friends-assignments
{"monitors":[{"recipe":"github-deployment","args":{"repo":"octo-org/app","deployment":42},"title":"Deploy"}]}
```
````

Use plain text without backticks in titles. Up to three monitors fit in one plan. The optional `interval` and `lifetime` fields use seconds. The [same limits](#limits-and-trust) apply to CLI and leader requests.

### Read the answer

The terminal displays the plan as usual and prints one outcome per request. Slack hides the plan and keeps the outcomes in the final answer footer in a DM or a channel that shares results. Long answers can be cut short without losing these lines. If the leader leaves a code fence open, Slack displays the outcomes and footer inside the code block. A stopped turn’s Slack card omits monitor outcomes. You can still see them with `gettomo monitor list`. Discord keeps its existing answer and shows no monitor lines.

```text
I’ll watch deployment 42.

#m1 Deploy — watching (every 60s)
```

The interval appears only while watching. Run `gettomo resume 1` with the leader task number to see current outcomes, for example `#m1 Deploy — succeeded`. Use `gettomo monitor show 1` with the monitor number to inspect the check. Keep the bridge running to poll. A monitor only reports status.

A refusal such as `Not started: At most 20 monitors can be watching` leaves the other requests and assignments in place. Each time GetTomo collects the turn, it looks up each request by the leader task and its position in the plan. GetTomo tries to start missing monitors if the plan was accepted and the run had not been cancelled when collection began. There is no time limit on retries. For example, install a missing script and collect the turn again, even a day later.

GetTomo reads the store once after all attempts so every line reflects the same moment. A monitor created after that read appears on the next collection. If the final read fails, GetTomo reports the outcomes it saw during the attempts.

Cancelling an entire run prevents new monitors only on collections that start after cancellation. It leaves existing monitors running. Slack’s Stop button and `gettomo run cancel <id> <member>` leave monitor requests alone. To end a monitor, use `gettomo monitor stop 1` or `stop monitor 1` in Slack.

The CLI’s `--json` turn report carries a `monitors` array in request order. An `existing` entry has `id`, `title`, `interval` and `state`. A `not-started` entry has a `reason`. GetTomo derives these entries from the store and keeps the original replies intact.

### What other conversations see

GetTomo rebuilds the Board for every coordinator prompt, including `ask @engineering "..." --reuse`. It spans all teams in the same GetTomo home and lists up to ten watching monitors and the three most recent endings within 24 hours, subject to the prompt context budget. Each line includes the ID, title, state, check or end age and up to 120 characters of untrusted result text. An empty Board is omitted. `resume 1 "another question"` sends only the new message. That follow-up can request monitors under its own task ID.

## In Slack

[Start, list and stop monitors in the owner DM](slack.md#monitors-in-slack). Discord support is pending. Monitors started elsewhere still run and appear in `gettomo monitor list`. With Slack paired, GetTomo attempts to send recent final results without an eligible Slack thread to the owner DM. Stopped monitors have no return message. Check `monitors` in the owner DM for delivery markers and `gettomo monitor show 3` for the full result of monitor 3.

## Choose a recipe

Supply a GitHub repository as `owner/name` and a positive integer ID. Install GitHub CLI on the bridge PATH and authenticate it with access to that repository.

| After `gettomo monitor add` | What the bridge reads |
| --- | --- |
| `github-run OWNER/REPO RUN` | `gh run view` with `--json status,conclusion`. Wait for completion. Only a success conclusion succeeds. |
| `github-pr-checks OWNER/REPO PR` | `gh pr checks` with `--json bucket`. Wait for checks to appear and finish. Then any failure or cancellation fails the monitor. Passed and skipped checks count as success. |
| `github-deployment OWNER/REPO DEPLOYMENT` | `gh api` retrieves the first [deployment status](https://docs.github.com/en/rest/deployments/statuses#list-deployment-statuses) with `per_page=1`. Missing, queued, pending and in-progress states wait. Success succeeds. Failure, error and inactive fail. |
| `script NAME [ARG ...]` | Run the owner's executable in the GetTomo home. |

## Install a script

Create the `monitors` directory inside your GetTomo home. Save this example as `monitors/release`, make it executable with `chmod 700`, and run `gettomo monitor add script release`. It checks for a marker file next to the executable.

```python
#!/usr/bin/env python3
import json
from pathlib import Path

ready = Path(__file__).with_name("release.ready").is_file()
print(json.dumps({
    "state": "succeeded" if ready else "pending",
    "text": "Release ready" if ready else "Waiting for release.ready"
}))
```

Exit zero and print one JSON object on the last nonempty stdout line. GetTomo splits output at LF or CRLF, skips empty lines at the end and parses the last remaining line unchanged, so only JSON whitespace may surround the object. Use `pending`, `succeeded` or `failed` and a plain string `text`. Report a confirmed deployment failure with `failed` and exit zero. A nonzero script exit signals a problem running the check. Result text is data and is never executed.

## Limits and trust

- Set `--interval` to 30–3600 seconds (default 60) and `--lifetime` to 60–86400 seconds (default 7200). GetTomo checks the 20-monitor limit when you add a monitor. A running bridge can execute two checks at once.
- The bridge measures elapsed time when it observes the process end, so a scheduling delay can make a check that finishes just under 30 seconds count as a timeout and trigger a retry at the next interval if the monitor is still watching. Combined stdout and stderr must fit within 64 KiB. GetTomo stores the first 120 characters of each title, including `--title` values, and the first 500 characters of each result.
- Names match `^[a-z][a-z0-9-]{0,31}$`. Install regular executable files directly under `monitors`. The bridge checks the file type, path and executable permission before each check and rejects symlinks. Pass up to eight literal arguments of up to 200 characters each, without NUL or a leading dash.
- The bridge uses fixed argument vectors without a shell. Scripts receive only PATH, HOME, TMPDIR and LANG when set. GitHub CLI may additionally receive GH_CONFIG_DIR, XDG_CONFIG_HOME, GH_TOKEN and GITHUB_TOKEN. Prompts and update notices are disabled. Keep secrets out of arguments and output, which persist in `monitors.db`.
- Treat `<home>/monitors/` as a trusted, owner-controlled directory. Anyone who can write there can run code as the owner. The file checks cannot prevent replacement between validation and launch. Scripts run with the bridge user's filesystem and network permissions. Only install trusted scripts, validate their inputs and protect the home and PATH from other writers.

## Troubleshooting

Check `gettomo bridge status` if `watching` persists without a check time. Inspect `gettomo monitor show 1 --json` for `lastText` and `consecutiveErrors`. Check executable permissions, the bridge PATH, GitHub login and repository access. Check the final JSON line and reduce output if needed. A valid result clears the count. Five consecutive errors produce `broken`. A check started before the deadline can still succeed or fail afterward. If it returns pending or a check error past the deadline, the monitor expires. The bridge also expires overdue monitors before starting another check, including after time offline. Create a new monitor after fixing a terminal problem.

A damaged row appears in `monitor list --json` with `_tag` set to `UnreadableMonitor`, the ID read from storage and a problem description. A damaged ID outside the safe integer range may be approximate in JSON. Healthy rows continue to advance. A damaged row marked `watching` still counts toward the limit. A row with an unreadable state can leave a slot open when you add a monitor. If that slot fills, restoring the row to `watching` can bring the total above 20.

The checksum covers the record text as returned by SQLite. Changes to the underlying bytes that decode to the same text can go undetected. The checksum helps detect accidental damage and offers no protection against deliberate edits.

Slack tracks each delivery by monitor ID and the identity of the monitor database. A new database can start again at `#m1` without inheriting delivery receipts from the previous database. Older databases share one legacy identity. Restore their Slack and monitor files from the same backup. Always stop the bridge before replacing either file.

The store keeps the last issued ID separately. If that counter is missing or damaged, new allocations return `blocked`. When the 20-monitor limit also applies, GetTomo reports `conflict` first and issues no ID. Existing monitors can continue. To clear a damaged row, stop the bridge, back up `monitors.db`, then remove the affected row or remove the file to discard all monitors and start a separate ID sequence. For a blocked store, verify its permissions (0600) and integrity before restoring a known good backup.

## Send results to a webhook

The [Chat bridge](coordinator.md) can send Monitor results to one owner-configured HTTPS endpoint, including [Grok Bot routines](grok-bot.md). No Slack or Discord pairing is needed.

**Privacy** — Monitor titles and stored result text leave this machine. Keep secrets out of both and use a URL you trust. The URL is visible in command history and in `notify show`. Supply the bearer key on stdin. GetTomo stores the target and delivery history in `webhook.db` (mode `0600`) in the GetTomo home.

```sh
printf '%s\n' "$ROUTINE_KEY" | gettomo monitor notify set https://example.org/hook --key-stdin
gettomo bridge start
gettomo monitor notify show --json
```

Every notify command accepts `--json`. Setting a URL replaces the previous target. Omit `--key-stdin` to remove authorization. With the flag, GetTomo strips one trailing newline and rejects an empty key. URLs are limited to 2048 characters and cannot contain a username or password. For local tests HTTP is allowed on `127.0.0.1`, `[::1]` and `localhost` only.

Run `gettomo monitor notify show` for the URL, key status and last ten deliveries. Run `gettomo monitor notify clear` to remove the URL and key while keeping history. Clearing pauses retries. The next attempt uses the current target. Changes cannot recall an in-flight POST.

The bridge sends any unsettled Monitor that ended within the last 24 hours, **including checks that ended before you configured the URL**. It sends `succeeded`, `failed`, `expired` and `broken` results. Stopped checks stay silent. The bridge sends one request at a time, with `Content-Type: application/json`, `User-Agent: gettomo/<cli version>` and, if set, `Authorization: Bearer <key>`.

```json
{
  "event": "monitor.ended",
  "monitor": {
    "id": "#m1",
    "number": 1,
    "title": "Deploy",
    "recipe": "script",
    "state": "succeeded",
    "text": "ready",
    "endedAt": "2027-01-01T10:00:00.000Z"
  },
  "message": "#m1 Deploy — succeeded · ready"
}
```

Delivery is at most once per Monitor within a monitor store generation. Replacing the monitor store starts a new generation, even if IDs repeat. The bridge records `posting` before sending and retries only when it knows the request did not leave or the receiver explicitly asks it to retry. A crash can cost a delivery. Changing the URL never replays a settled result. The bridge waits up to 7 seconds for a webhook post in progress once it begins closing its chat connections.

| Outcome | Delivery state and next step |
| --- | --- |
| HTTP 2xx | `sent`. The endpoint accepted the request. |
| DNS failure, connection refused or invalid target before sending | `pending`. Retry after at least 60 seconds. |
| HTTP 429 or 503 with a valid Retry-After | `pending`. The bridge waits at least 60 seconds and at most one hour between attempts, even for a zero delay or a date in the past. |
| Redirect or other 4xx | `refused`. No redirect or retry. |
| Timeout after 10 seconds, connection reset, other 5xx, unknown outcome or interrupted `posting` | `unconfirmed`. Check the receiver. There is no automatic retry. |
| First seen over 24 hours after ending | `skipped`. No request. |
| Retry window elapsed 24 hours after ending | `expired`. No more attempts. |

Grok Bot allows 200 runs per hour per routine. A 200 response confirms acceptance without a run ID. Look in the assistant's chat for the result.
