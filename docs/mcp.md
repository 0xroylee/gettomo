# Connect a personal agent to GetTomo

**Experimental and off by default since 0.7.0.** Set `GETTOMO_EXPERIMENTAL=mcp` in your MCP client’s server environment and restart the server.

Start `gettomo mcp` from the project the agent may work in. The client launches the process and communicates over stdin and stdout. No chat pairing or background bridge is required. Use a trusted local client. It can spend model credits, read recorded conversations and receive model output containing private project context.

Here is a client configuration for Paseo. Set the client's working directory separately. Choose `herdr` or `rex` for a [terminal runtime](terminal-runtimes.md), or omit `--runtime` to use the configured runtime.

```json
{
  "mcpServers": {
    "gettomo": {
      "command": "gettomo",
      "env": { "GETTOMO_EXPERIMENTAL": "mcp" },
      "args": ["mcp", "--runtime", "paseo"]
    }
  }
}
```

Keep the working directory, environment, home, runtime and endpoint under local control. Pin a known host with `--host-id <id>`. Otherwise the first successful host lookup pins this process. Start a new process to change projects or hosts.

## Teach your agent the workflow

Copy the [GetTomo skill directory](../skills/gettomo) into your host's skills directory, keeping `gettomo/SKILL.md` together. For a project-local Codex skill, use `.agents/skills/gettomo/SKILL.md`. The skill covers choosing a teammate, inspecting prior work and recovering safely. Configure the MCP connection separately.

Try asking “What did Max find about the login redirect? Only inspect existing work.” The agent can use `suggest` and `readThread` without sending a new request. An explicit request to investigate further lets it continue that task with a new prompt.

## Delegate and collect

1. Call `catalog` with `{}` for the host, models, teammates and teams. Call `suggest` with `{"prompt":"check login redirect"}` to find prior work without sending a message.
2. Give a specialist the task directly with `ask` and `{"target":"max","prompt":"Check login redirect","requestId":"login-1","wait":false}`. Only target `@engineering` if you want its leader to coordinate a team. To send to a uniquely matching existing session, use `route` with the same arguments instead of `ask`. A weak or tied match sends nothing.
3. Save the returned `taskId`. For task 12 call `collect` with `{"taskId":12}`. Collection can release team assignments and start synthesis. Use `readThread` with the same input to inspect recorded turns without advancing work.
4. Continue with `resume` and `{"taskId":12,"prompt":"Check the callback too","requestId":"login-2"}`.

Reuse the same tool, target or task, prompt and request ID on retry, including after a disconnect. A new turn needs a new ID. Use 1–124 ASCII letters, digits, dots, underscores, colons or hyphens, starting with a letter or digit. Save your original input before sending. For MCP dispatches, `clientRequestId` and `task.requestId` return your input unchanged, even when it starts with `mcp:`. Older builds returned the internal ID in `task.requestId`. Use your saved input when recovering an older call. The ledger adds its own `mcp:` namespace internally. CLI `ask --reuse` skips MCP sessions.

Calls run in order. The default wait for `ask`, `route`, `resume` and `collect` is 45 seconds. Common MCP clients time out requests after 60 seconds, so this leaves time to return a receipt. Set `timeoutMs` from 1 to 600000 or use `wait: false` to return early. Team concurrency accepts `limit` from 1 to 8.

## Read a result

Check `isError` first. When it is true, read the first text block as `<code>: <message>`. Tool errors omit `structuredContent`.

If the code is `uncertain` and the message names a task, save that task ID and call `collect` with it before sending another prompt. For example, use `{"taskId":12}` for task 12. Collection checks delivery without resending the original prompt. The message names a task only when this MCP server made the unconfirmed dispatch itself from the current working directory. Otherwise it carries no task ID. If there is no task ID, or delivery remains unconfirmed after `collect`, ask the owner to investigate locally. Never retry with a fresh request ID.

For successful calls, read `structuredContent` or parse the first text block as JSON. A dispatch or collection includes the detailed report plus these fields.

```json
{
  "taskId": 12,
  "clientRequestId": "login-1",
  "state": "running",
  "answer": null,
  "next": { "tool": "collect", "arguments": { "taskId": 12 }, "mayDispatch": true }
}
```

- `state` covers the whole turn. Only `completed` supplies an `answer`. A leader can finish planning while assignments are still running. Completed synthesis takes precedence over the planning reply.
- For `running`, `collect` can advance authorized work. For `blocked` or `needs-attention`, inspect the task and ask the owner to resolve the issue locally. For `uncertain`, preserve the original request ID and check delivery before doing more work.
- `next` is a suggestion. Check the owner's intent before acting, particularly when `mayDispatch` is true. A matching `suggest` result offers `readThread` for inspection. `clientRequestId` is null when collecting a task without an MCP request ID.
- On `invalid_target`, check the lowercase name in `catalog`. On `no_match` or `ambiguous`, inspect or ask which session to use. On `request_mismatch`, recover the original arguments. A `read_only` error requires a local owner decision.

Large turns keep the receipt even if the full report would exceed the frame limit. `reportOmitted: true` means the detailed task and assignment records were omitted. When even the final answer cannot fit, `answerOmitted: true` accompanies a null answer. Read the task locally with `gettomo task <taskId>` instead of repeating the send.

## Inspect work

| Tool | Input | Result |
| --- | --- | --- |
| `sessions` | `{}` | Live linked sessions in this workspace, task IDs, statuses, blocker kinds and next actions |
| `runs` | `{}` | Team runs for this directory, runtime and host, without prompts or queue changes |
| `previewDelivery` | `{"taskId":12,"checks":["bun run check"]}` | Repository, base, branch, file counts and PR states for an existing completed editable task |

Only the local CLI can start an editable task with `--edit`. MCP cannot grant edit access, execute proposed checks or publish. Preview uses the [delivery workflow](terminal-runtimes.md#deliver-edits-as-a-pull-request) to query Git and GitHub for the default branch of `origin`. Run the local CLI preview to review paths and obtain an approval code.

## Protocol

Use [MCP initialization](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle) followed by `notifications/initialized`, then `tools/list` and `tools/call`. The server accepts newline-delimited JSON-RPC 2.0 over UTF-8 [stdio](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports), up to 1 MiB per line in either direction. Versions `2025-06-18` and `2025-11-25` advertise output schemas and return structured successes with a text fallback. Version `2024-11-05` receives text only. Protocol failures use JSON-RPC errors. Close stdin to stop the server.
