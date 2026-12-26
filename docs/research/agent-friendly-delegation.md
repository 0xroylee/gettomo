# How a personal agent can delegate work through GetTomo

This note records the baseline at `0e92e81`. See the [current tool contract](../mcp.md) and [live client evaluation](../testing.md#live-mcp-client-evaluation) for the follow-up.

Start with a common request. “Find out why login redirects twice. If Max already investigated it, use that work.” The agent needs to choose a teammate, find any prior investigation, and know whether the next call will spend model credits. After a disconnect it also needs to recover the same task.

**Recommendation** — Keep the ten existing MCP tools for now. Fix the retry and collection instructions first. Make prior work easy to inspect, then measure whether the agent still needs a higher-level tool.

## How I would teach a personal agent to use GetTomo today

1. If the owner gives a task number, open it with `readThread`. Otherwise call `suggest` with the question. On a unique match, read that task. If the recorded answer resolves the question, report it with its task number and stop. This path needs two calls and zero new model turns.
2. If the owner wants new work on that same investigation, use `resume` with the chosen task number and a new request ID. This pins the selection. Use `route` only when the owner wants GetTomo to select a matching session at send time. If there is a tie, ask which task to continue.
3. For a fresh investigation, use `ask` with `target: "max"`. Consult `catalog` only if the target is unclear. Delegate to `@engineering` only when team coordination is intended. The personal agent owns the reply to the user.
4. Save the original outbound tool arguments before sending. For an acknowledgement lost in transit, replay the exact call. Once a task number is known, use that number. Inspect with `readThread`, or use `collect` to settle authorized work. Never treat a timeout as permission to start another task.
5. For a team, check the workers and requested synthesis before claiming completion. If synthesis succeeded, use its answer. If a permission prompt blocks progress, hand it to the owner in the runtime. Do not attempt to approve it through MCP.

## What happened in the built CLI

I used Python MCP SDK 1.27.0 against `gettomo mcp` at `0e92e81` with an isolated scripted runtime. The roster matched [the CLI sandbox](../../tests/integration/cli-sandbox.ts). I compared the client responses with the runtime's recorded messages. These are deterministic interface checks. They do not measure how often a model makes each mistake.

| Experiment | Observed result | Proposed change |
| --- | --- | --- |
| Send `ask(max, "Check login redirect", requestId="q1", wait=false)` twice, then copy the returned `task.requestId` into the same request | The first two calls produced one send. The returned value was `mcp:q1`. Using that as input created task 2 with `mcp:mcp:q1` and a second send. | Expose the exact client ID as the replay value. Keep the [ledger namespace](../../apps/cli/src/rpc.ts) internal. Never strip a caller's leading `mcp:` because it can be part of a valid ID. |
| Call `sessions` while the reply is waiting for collection | The runtime was idle, the task was running and the action said `Collect reply: gettomo resume 1`. MCP `resume` requires a prompt and starts a follow-up. | Render the correct next action per surface. MCP should offer `collect({taskId: 1})` for this case. Keep the existing CLI hint in the CLI. |
| Start a team task that requests one worker and synthesis, then call `readThread`, `collect`, `collect` | The team had sent one message after inspection, three after collection and still three after replay. The leader's completed `task.result` said “I'll ask Max.” The actual answer was in `synthesis.task.result`. | Return an overall work state and an `answer` when ready. Label actions that may dispatch work. Check against the [SDK answer selection](../../packages/sdk/src/helpers.ts) on settled turns. |
| Try an unmatched route, then reuse an existing ID with a changed prompt | Both returned the same generic conflict. A malformed ID and an attempted edit also shared one generic validation error. | Give safe reason codes such as `no_match`, `request_mismatch`, `invalid_request_id` and `read_only` when verified. Never suggest a fresh ID after uncertain delivery. Keep raw inputs and runtime errors private. |

## Patterns worth borrowing

| Decision | What another tool does | Proposal for GetTomo |
| --- | --- | --- |
| Who should handle this? | [Claude Code](https://code.claude.com/docs/en/sub-agents) uses short subagent descriptions to select a specialist and loads the detailed instructions when the specialist runs. | Give each teammate a short “use when” description in `catalog`. For example, “Max traces authentication failures and tests backend fixes.” Keep private role prompts out of discovery. |
| Did work start? | [OpenClaw](https://docs.openclaw.ai/concepts/session-tool) returns a run ID and a child session key immediately on background dispatch. Its status tool can report what a session is waiting for. | Return a compact receipt with the task ID, current state and the next safe action. Keep the original request ID stable on retries. |
| Will checking progress start more work? | [Codex App Server](https://developers.openai.com/codex/app-server/) separates reading stored thread metadata, loading history, resuming a thread and starting a turn. | Make the cost boundary explicit. [GetTomo's `readThread`](../mcp.md#delegate-and-collect) inspects recorded turns. `collect` can dispatch pending teammates or start synthesis. Mark that consequence in the tool description and any suggested action. |
| How much history is enough? | [OpenClaw](https://docs.openclaw.ai/concepts/session-tool) bounds history responses and reports omitted content. [Anthropic](https://www.anthropic.com/research/writing-tools-for-agents) describes concise and detailed responses for different tasks. | Offer a compact latest-turn view with a visible truncation flag and a way to fetch earlier turns. Preserve full history for explicit requests. |

## A small first experiment

Keep the existing tools. Start with `suggest`. When a unique visible session matches, return a proposed next call alongside the reason. A client could inspect task 12 before deciding whether to send a follow-up.

```json
{
  "decision": "session",
  "friend": "max",
  "taskId": 12,
  "next": {
    "tool": "readThread",
    "arguments": { "taskId": 12 },
    "mayDispatch": false
  }
}
```

Build the suggestion from verified metadata. Recheck workspace, host and membership on every call. If two sessions tie, ask the owner to choose. Never infer authorization from a teammate's reply.

For an async send a short receipt could look like this. This is a proposed response, alongside the existing report during migration.

```json
{
  "taskId": 12,
  "clientRequestId": "q1",
  "state": "running",
  "answer": null,
  "next": {
    "tool": "collect",
    "arguments": { "taskId": 12 },
    "mayDispatch": true
  }
}
```

Generate `next` from trusted task state and a fixed tool allowlist. Keep the choice to execute it with the caller. `mayDispatch` describes the tool's capabilities, so even a direct task can conservatively show that warning for `collect`.

The [MCP tools specification](https://modelcontextprotocol.io/specification/2025-11-25/server/tools) supports `structuredContent` with an optional `outputSchema` and recommends a JSON text fallback for compatibility. Produce both from one sanitized object. Test older clients against the existing text format.

## How to evaluate the change

Following [Anthropic's tool evaluation guidance](https://www.anthropic.com/research/writing-tools-for-agents), compare completion, tool calls, errors, token use and elapsed time on the same tasks. Start each trial with only the user's request and advertised tools. Include a fresh task, a prior match, a tie, a lost acknowledgement and a blocked team. Count unintended sends separately. Any extra paid turn during inspection or duplicate delivery on retry fails the trial.

Use three variants in order. First record the current behavior. Then change only server instructions and tool descriptions. Finally add the structured receipt and safe errors. Keep the runtime scenarios and model settings fixed, repeat each case and grade the final answer against the recorded result. Reject any variant that crosses a workspace boundary, returns a planning message as the final answer or silently starts another investigation. Try a combined delegation tool only if choosing among existing tools still causes failures.
