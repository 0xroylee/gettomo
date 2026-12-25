# Keep watch after closing the terminal

The local background daemon holds chat bridge connections open for headquarters and advances queued team runs. Session coordination, scheduling, and live session supervision belong in your runtime, such as Paseo, Orca, Herdr, Rex, or T3 Code. Run `gettomo init` and [create the `@engineering` team](quick-start.md#create-a-team) first. Then run these commands from your project directory. Skip the `watch` line to keep your current filter.

```sh
gettomo daemon start
gettomo watch @engineering
gettomo daemon status
gettomo daemon events
gettomo daemon blockers
gettomo daemon digest
```

Run `gettomo daemon start` from a different project directory to switch the running daemon to that project. It waits for the previous worker to stop and starts the replacement in the new directory. Running it again from the same directory keeps the current worker. `gettomo daemon status` shows the active project folder, and private `/whats-going-on` views in headquarters show its name.

The daemon watches linked teammates across directories on the selected Paseo host. `gettomo watch @engineering` limits notifications to that team's teammates. Use `gettomo watch --all` to clear the filter. This setting persists and only affects monitoring. Jobs keep their own targets.

Check `events` for status changes and actions such as collecting a reply or answering a permission in Paseo. `digest` reports the current counts and up to seven daily snapshots taken at the first successful scan of each UTC day. Use `gettomo daemon blockers` to see permissions, failed or uncertain idle work, errors, unavailable sessions, and stalls from the last successful scan. Check `gettomo daemon status` for scan freshness.

A running session with an unchanged Paseo update timestamp for 15 minutes gets one stall alert. A newer timestamp resets the timer. A long tool call can be quiet, so GetTomo leaves the session running. To change the threshold, start the daemon with `gettomo daemon start --stall-after 30m`. [Slack](slack.md) can deliver alerts and optional owner-only tool decisions to headquarters.

## Queue work explicitly

Monitoring alone sends no prompts. The following commands authorize real work with your configured providers. They can consume quota and use your teammates' tools. Replace `2` with a task ID from `gettomo tasks` and `max` with a teammate name from `gettomo list`.

```sh
gettomo daemon follow 2 "Review the remaining failures" --after 10m
gettomo daemon schedule max "Summarize open issues" --every 1d
gettomo daemon jobs
```

To cancel a job, run `gettomo daemon cancel <job-id>` with its ID from the jobs list. A follow-up waits for the original session to be ready. A routine opens a new session in the directory where you scheduled it. The first run defaults to one interval from now. Set `--after 0s` to start immediately. Durations are whole seconds, minutes, hours, or days. The minimum repeat interval is one minute. After downtime, the daemon runs a missed routine at most once, then returns to its original cadence. Jobs never approve permissions automatically. Use `gettomo tasks` and inspect the original session before rescheduling an uncertain send.

`gettomo daemon stop` stops only the local GetTomo daemon. It leaves Paseo, its sessions, and pending jobs intact. Run `gettomo daemon start` again after a reboot or to pick up a new build. To supervise the process yourself, use `gettomo daemon run` in the foreground. Both modes accept `--interval 15` to set the fallback scan interval in seconds. Only one daemon can own a GetTomo home at a time.

The local `coordinator.db` stores watch settings, activity, and job prompts alongside `friends.db`. Job listings and event messages omit prompt text. Protect the entire GetTomo home as private data.
