# Connect a personal agent to GetTomo

Start `gettomo mcp` from the project the agent may work in. The client launches the process and communicates over stdin and stdout. No chat pairing or background bridge is required. Use a trusted local client. It can spend model credits, read recorded conversations and receive model output containing private project context.

Here is a client configuration for Paseo. Set the client's working directory separately. Choose `orca`, `herdr` or `rex` for a [terminal runtime](terminal-runtimes.md), or omit `--runtime` to use the configured runtime.

```json
{
  "mcpServers": {
    "gettomo": {
      "command": "gettomo",
      "args": ["mcp", "--runtime", "paseo"]
    }
  }
}
```

Keep the working directory, environment, home, runtime and endpoint under local control. Pin a known host with `--host-id <id>`. Otherwise the first successful host lookup pins this process. Start a new process to change projects or hosts.

## Delegate and collect

1. Call `catalog` with `{}` for the host, models, teammates and teams. Call `suggest` with `{"prompt":"check login redirect"}` to find prior work without sending a message.
2. Give a specialist the task directly with `ask` and `{"target":"max","prompt":"Check login redirect","requestId":"login-1","wait":false}`. Only target `@engineering` if you want its leader to coordinate a team. To send to a uniquely matching existing session, use `route` with the same arguments instead of `ask`. A weak or tied match sends nothing.
3. Save the returned `task.id`. For task 12 call `collect` with `{"taskId":12}`. Collection can release team assignments and start synthesis. Use `readThread` with the same input to inspect recorded turns without advancing work.
4. Continue with `resume` and `{"taskId":12,"prompt":"Check the callback too","requestId":"login-2"}`.

Reuse the same tool, target or task, prompt and request ID on retry, including after a disconnect. A new turn needs a new ID. Use 1–124 ASCII letters, digits, dots, underscores, colons or hyphens, starting with a letter or digit. GetTomo adds `mcp:` to keep these receipts separate from SDK calls. CLI `ask --reuse` skips MCP sessions.

Calls run in order. Dispatch and collection default to waiting up to 60 seconds. Set `timeoutMs` from 1 to 600000 or use `wait: false` to return early. Team concurrency accepts `limit` from 1 to 8.

## Inspect work

| Tool | Input | Result |
| --- | --- | --- |
| `sessions` | `{}` | Live linked sessions in this workspace, task IDs, statuses, blocker kinds and next actions |
| `runs` | `{}` | Team runs for this directory, runtime and host, without prompts or queue changes |
| `previewDelivery` | `{"taskId":12,"checks":["bun run check"]}` | Repository, base, branch, file counts and PR states for an existing completed editable task |

Only the local CLI can start an editable task with `--edit`. MCP cannot grant edit access, execute proposed checks or publish. Preview uses the [delivery workflow](terminal-runtimes.md#deliver-edits-as-a-pull-request) to query Git and GitHub for the default branch of `origin`. Run the local CLI preview to review paths and obtain an approval code.

## Protocol

Use [MCP initialization](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle) followed by `notifications/initialized`, then `tools/list` and `tools/call`. The server accepts newline-delimited JSON-RPC 2.0 over UTF-8 [stdio](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports), up to 1 MiB per line in either direction. Each successful tool result contains JSON in the first text content block. Check `isError` before parsing it. Protocol failures use JSON-RPC errors. Close stdin to stop the server.
