# GetTomo

Use the GetTomo workspace panel to start a task with a local Friend or group, view Friend and group threads, check linked sessions and open an agent in Paseo. Use Collect reply to record a result. Collecting a group turn can start its assigned workers.

Use the Agents tab to browse available models, create or edit Friends and create groups for the local CLI.

Requires Paseo 0.21.5 or newer and the GetTomo CLI on the daemon host. The plugin invokes the local executable at `~/.local/bin/gettomo` or the absolute path in `GETTOMO_BIN`. The CLI and plugin must target the same Paseo host.

The panel sends task instructions and agent profile changes to the local CLI. Agents run with the project's existing tool permissions and model costs. Clients with plugin access can start work and manage Friends or groups on that host. Use this plugin only with trusted clients. The panel shows names, models, group definitions, task threads and workspace session status.
