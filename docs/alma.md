# Run a GetTomo teammate in Alma

Use this runtime to open a native [Alma](https://alma.now/) chat for a teammate and continue it from GetTomo. You can watch the chat in Alma. Send follow-ups through GetTomo so it can match the answer to the right request.

## Connect a project

1. Start Alma 0.4.3220 or later on this computer. Make sure the `alma` command is on your PATH and a chat model is enabled. GetTomo excludes ACP agents because they can bring their own tools.
2. In Alma, add the project folder once. In your terminal, open the same folder and run `alma project list` to check the path. GetTomo requires exactly one matching local project.
3. Run these commands from the project. The example assumes a fresh GetTomo home and the starter teammate Max. If you already have a team, use a teammate configured with a model from this catalog.

```sh
gettomo models --runtime alma
gettomo setup --runtime alma
gettomo ask max "What is the test command in package.json?" --request-id test-script --no-wait
gettomo sessions --live
```

Use the task number printed by `ask` in both commands below. The first collects the answer. The second sends another question to the same Alma thread.

```sh
gettomo resume 1
gettomo resume 1 "Which file defines that script?"
```

For unattended setup, run `gettomo setup --yes --runtime alma --model '<providerId>/<modelId>'` with a model from `gettomo models --runtime alma`. Setup saves the runtime for this GetTomo home. To override it for one command, pass `--runtime alma`.

## What GetTomo can do

Each turn requests Alma's read-only mode with Read, Glob and Grep and no MCP servers. Alma may also offer display tools such as charts. GetTomo refuses `--edit` and cannot approve tool calls on this runtime. This requires a trusted Alma installation. Alma's own memory, plugins, account settings and provider policies apply. The provider can receive the prompt, project context and files the model reads.

Keep the GetTomo home private. Its `alma.db` stores the links to managed Alma conversations. Alma keeps its own chat history. GetTomo lists its managed sessions and leaves unrelated Alma chats alone.

## Connection and recovery

- Alma normally listens at `http://localhost:23001`. For a different local port, set `ALMA_API_URL` to the same loopback HTTP origin for all commands, including the bridge. GetTomo does not save this environment variable.
- Keep the same project, Alma device, address, model and GetTomo home. If the thread is busy, wait and collect the original task. Avoid changing a managed chat in Alma while GetTomo is using it. Another writer can interfere between a status check and a send.
- After a timeout, run `gettomo resume <task-number>` without a prompt. If the send was interrupted, inspect the Alma chat and the task before starting replacement work. Reuse the original request ID and identical input on retry. A changed history or an unverifiable answer blocks automatic continuation.
