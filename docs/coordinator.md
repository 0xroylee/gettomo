# Run the local chat bridge

Discord is experimental. Set `GETTOMO_EXPERIMENTAL=discord` when starting the bridge to connect a paired Discord bot. Restart the bridge after changing the setting.

The local chat bridge listener keeps paired Slack and Discord connections open for headquarters, refreshes live runtime permission blockers, and advances queued `@team` runs. Run `gettomo init` and [create the `@engineering` team](quick-start.md#create-a-team) first, then start the listener from your project directory:

```sh
gettomo bridge start
gettomo bridge status
gettomo bridge stop
```

`gettomo daemon` remains a compatibility alias for `gettomo bridge`.

Run `gettomo bridge start` from a different project directory to switch the active project. The command asks the current listener to finish its turn and stop, then launches a replacement in the new directory. Running `gettomo bridge start` again in the same directory leaves the running worker alone. `gettomo bridge status` prints the process ID, active project path, last runtime scan timestamp, and any connection error.

Only one listener can hold a GetTomo home at a time. To supervise the process yourself, run `gettomo bridge run` in the foreground. Both `start` and `run` accept `--interval 15` to set the fallback scan cadence in seconds, from `1` to `3600`. `gettomo bridge stop` stops only the local GetTomo listener and leaves your runtime and live sessions untouched.

## <a name="queue-work-explicitly"></a>Schedule recurring work in your runtime

The bridge runs [owner-requested monitors](monitors.md) with a deadline and a limit of one terminal notice per monitor. The CLI exposes results locally. GetTomo has no general cron scheduler, mirrored activity database or per-task completion nudges. Runtimes own session scheduling, stall detection, heartbeats and permission queues.

To queue a multi-agent team assignment without sending prompts immediately, use `gettomo run add @engineering "<prompt>"`. A running `gettomo bridge` listener advances queued team runs in the directory where they were added, or you can advance one step manually with `gettomo run step <id>`.

The bridge holds a SQLite write lock on `coordinator.lock` to allow one instance per GetTomo home. The `control` table in `coordinator.db` records the active project path and scan health. Upgrades leave legacy tables untouched. Protect the entire GetTomo home directory as private owner-only state.
