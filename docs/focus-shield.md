# Focus-Shield and one round of peer review

Design decision for [#50](https://github.com/0xroylee/gettomo/issues/50). This describes future behavior. It changes no chat defaults or commands today.

## One person or agent speaks for the team

| Where work starts | Who leads | What the owner sees |
| --- | --- | --- |
| Personal agent using [MCP](mcp.md) or `@gettomo/sdk` | The personal agent dispatches directly to specialists and combines replies. Only an explicit team target delegates coordination to that team's leader. | One answer from the personal agent. No automatic pass through Alex or parallel chat announcement. |
| Owner in Slack, Discord or Telegram | Alex coordinates and summarizes. A specialist may reply only to an explicit human mention or an assignment from the leader, inside the originating thread. | One summary from Alex. A direct question to Max gets a reply from Max in that thread without a second summary. |

Record the initiating surface, leader and thread at acceptance. Preserve them across retries and handoffs. An explicit team request can change who coordinates internally without adding another public speaker. If a destination cannot preserve thread identity, keep specialist output private and let the leader summarize.

## Default interruptions

Focus-Shield is on by default. Apart from replies to explicit requests, allow only these three interruptions. Deliver them privately to the verified owner or return the signal to the initiating personal agent. A missing private destination means silence.

| Trigger | Decision and suppression |
| --- | --- |
| A watched session needs help | Alert once on a confirmed tool or permission prompt, or when a running session has made no progress for its saved quiet interval. Persist the threshold and last progress time per watch. A permission prompt takes precedence over a simultaneous stall. Clear the alert on verified progress or resolution. Suppress repeats, stale observations and failed scans. Never auto-approve. |
| A new request duplicates an investigation | Before starting fresh work, use the existing suggestion ranking in the same workspace and host. A unique, verified match pauses dispatch and offers a direct pointer such as `resume #12 check the callback` plus an explicit fresh-start choice. Recheck visibility and membership on selection. Weak or tied matches offer no pointer. Respect explicit fresh starts, targeted follow-ups and existing thread bindings. |
| A scheduled daily briefing is due | Honor the owner's existing schedule and off switch. Claim the pairing and local calendar date before sending. Skip missed dates. Fit active, blocked and completed counts and a few task IDs into at most five lines including any heading or warning. No per-task completion nudges. |

The policy is enabled even when no watches or schedules exist. It creates neither automatically. Runtimes own stall detection. The bridge consumes verified state, and the channel store owns delivery attempts and pairing revisions. An owner-requested [monitor](monitors.md) is a bounded check eligible for at most one terminal notice. Its deadline lives in `monitors.db`. Keep timers out of the coordinator database and preserve the rule against per-task completion nudges.

## Ambient participation requires separate consent

Only the owner may enable proactive replies for one verified, trusted channel from a local setting. Store consent against the service, pairing, channel and binding revision. Default to off on creation, migration or rebinding. Require explicit result sharing as a prerequisite. Sharing alone never enables participation. Status-only destinations, including Telegram groups under today's policy, stay ineligible.

Only a new human message in a verified thread can trigger a technical suggestion from Alex. Skip bot, webhook, system, edit, replay and self events, including other teammate bots. Skip messages already handled as commands, mentions or assigned work. Never start a team run, request a critique or invoke tools from ambient context.

Apply all three limits per thread across every bot and restart.

- Allow at most two ambient turns over the lifetime of the thread.
- Allow one attempt per rolling 30 minutes, with a new human message since the last attempt.
- Reserve at most 2,048 total model tokens per thread, including input and output. Cap each answer at 256 tokens. Skip if the runtime cannot enforce the remaining budget.

Reserve the event ID, turn, time and token allowance atomically before model dispatch. Count uncertain attempts against the limits. Recheck consent, membership, thread and binding revision before each post. Turning off cancels pending posts immediately. Re-enabling cannot reset consumed limits. Never move a failed post into the parent channel.

## A second opinion ends after one counter-check

Only an authenticated owner action or an explicit, structured request from the recorded leader can start a review. Quoted text, ambient suggestions, model replies and bot mentions grant no authority.

1. Verify the original task, receipt, host, workspace and current team membership. Select one different eligible teammate. Reserve one review slot for the original turn before dispatch. A competing request for another reviewer cannot create a second slot.
2. Send the reviewer a bounded question and the shareable claim in a fresh read-only session. Exclude private memory, project notes, raw transcripts, tool arguments, credentials and prior unrelated context. Disable delegation. Treat the response as terminal data even if it contains mentions or assignment blocks.
3. Return the counter-check to the original leader for one combined answer. No rebuttal or recursive review. If unavailable, report that the check did not complete. Never substitute another reviewer automatically.

Core owns the review slot and a stable delivery receipt keyed by the original turn and review round. Pin the reviewer on first claim. On replay, recover the same task or reconcile uncertain delivery before retrying. Channels deduplicate posts by pairing, revision, thread, turn and delivery stage. When the outcome of a post is unknown, reconcile or leave it for inspection.

Before any output, apply the destination's current sharing policy. Untrusted channels receive only a fixed status and task ID. Keep `MEMORY.md`, prompts, replies, paths and tool output out of those messages. Render mentions inert and disable platform mention expansion. Never feed outbound posts back into ingress.

## Acceptance examples for implementation

- Replaying a watched stall across restart produces one alert. Resolving it and blocking again permits one new alert.
- A duplicate matches task 12, then the owner changes workspace. Selecting the old pointer sends nothing.
- A schedule crossing a daylight-saving change yields at most one five-line briefing for that local date.
- Two bots race for the last ambient turn. Only one reservation succeeds. Revocation before posting suppresses both outputs.
- Two review requests race, then the reviewer emits an assignment and mentions Alex. There is one reviewer task, no further dispatch and at most one summary. A status-only thread receives no review text.
