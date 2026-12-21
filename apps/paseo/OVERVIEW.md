# Agent Friends

Use the Agent Friends workspace panel to start a task with a local Friend or group, check linked sessions and open an agent in Paseo. Use Collect reply to record a result. Collecting a group turn can start its assigned workers.

Requires Paseo 0.21.5 or newer and the Friends CLI on the daemon host. The plugin invokes the local executable at `~/.local/bin/friends` or the absolute path in `FRIENDS_BIN`. The CLI and plugin must target the same Paseo host. Set up Friends and groups in the CLI first.

The panel sends task instructions to the local CLI. The agent runs with the project's existing tool permissions and model costs. Clients with plugin access can start work on that host. Use this plugin only with trusted clients. The panel shows names, models, group sizes and workspace session status. Open a session to read the transcript.
