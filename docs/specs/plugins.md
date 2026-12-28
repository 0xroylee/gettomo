# Installable plugins and Team Manager

The owner installs a trusted official package separately. The base CLI ships no Team Manager implementation or dependencies. Install pins the version, checks compatibility and leaves the plugin disabled until the owner selects paired destinations. List, enable, disable and uninstall work through the CLI. Uninstall retains private data.

The bridge runs enabled plugins in Bun Workers in its own process. A versioned interface connects verified owner messages, private replies and shared operations. Keep bot credentials and private GetTomo databases out of the plugin interface. Stop routing on disable, pairing change or failure. A broken worker must leave the existing bot usable.

Team Manager owns discovery across Paseo, Orca, Herdr and Rex, groups related jobs, tasks and sessions, and shows incomplete sources. Use titles, latest replies, dependencies and evidence to recommend decisions, test instructions and release candidates. A completed turn alone cannot authorize deployment. Keep the SDK dependency-free.

At 09:00 Asia/Hong_Kong, deliver one report per selected Slack, Telegram or Discord owner DM. Include approvals and discussions, completed work, test and release readiness, and numbered proposals with reasons. During the day group only new decisions blocking active work. Remember decisions, priorities and deferrals across restarts and destinations.

Test the packaged CLI, worker messages and real chat adapters with simulated transports. Start with unlinked work in the runtimes. Reply to the report with “Start 1 and 2. Defer 3 until next week.” Only those two ready tasks start, once each even with simultaneous approvals. Preserve the deferral. Verify disabling leaves existing conversations usable. Compare package size, startup and idle memory. Measure time to understand work and manual session checks over seven days against a baseline.
