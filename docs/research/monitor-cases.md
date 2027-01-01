# Monitor cases and evidence

This page lists what an owner can do with [monitors](../monitors.md), the tests that cover each case and what is still unverified. It describes `develop` at [`0df7daa`](https://github.com/0xroylee/gettomo/commit/0df7daa074b2eab3e11b1da001518e4c90c1e378). Every test here uses loopback Slack fixtures. No monitor case has run in a real Slack workspace.

## Flow

```text
Slack command           Team leader               CLI
watch, owner DM         monitors in its plan      gettomo monitor add
      |                        |                        |
      v                        v                        v
  monitor store: monitors.db keeps every monitor and its state,
  and the Board shows them to each leader prompt
                               ^
                               |  reads due monitors, saves each result
                               v
  chat bridge, no model: one check per interval (default 60 seconds)
  gh run | gh pr checks | gh deployment status | owner script
               |                                   |
               v                                   v
  while watching                       at the end
  one status reply in the thread,      succeeded, failed, expired or broken:
  edited in place                      one return message, also broadcast to the DM
```

Turns, commands and briefings never wait for a monitor.

## Cases

Slack commands go in a new top-level message in the paired owner DM while the chat bridge is running.

| # | Case | Do | Expect | Tests |
| --- | --- | --- | --- | --- |
| 1 | Start a monitor from Slack | Send `watch github-pr-checks acme/app 12` | One status reply under the command, edited as the state changes. At the end, one return message in the thread, also broadcast to the DM. | [s-1 s-5d][s-1] |
| 2 | Keep working while it runs | Send a prompt in another thread | The turn does not wait for the monitor. | [s-1 s-5d][s-1], [C4][c4] |
| 3 | Ask a team leader in plain words | In a DM that targets a team, send "Tell me when GitHub deployment 42 in octo-org/app finishes" | The leader starts the monitor from its plan. The answer ends with `#m1 Deploy — watching (every 60s)`. | [l-1 l-3 l-9 l-10 l-11][l-1], [l-2][l-2], [l-5][l-5], [v-8][v-8] |
| 4 | List and stop | Send `monitors`, then `stop monitor 3` | Active monitors and those ended in the past 24 hours. Stopping requests a final status edit and sends no return message. | [s-2 s-6][s-2], [C2][c2] |
| 5 | Use the CLI without Slack | `gettomo monitor add github-run octo-org/app 123456 --title "Release"`, then `list`, `show 1` and `stop 1` | The monitor is saved at once, even with the bridge stopped. Checks run while the bridge runs. | [m-1 m-5 m-10][m-1], [m-9][m-9] |
| 6 | Run an owner script | Put an executable at `<home>/monitors/release`, then send `watch script release` | The bridge runs it every interval and reads `pending`, `succeeded` or `failed` from the last JSON line. | [m-3][m-3], [K3][k3], [s-1 s-5d][s-1] |
| 7 | Failure, deadline or broken check | Nothing | A return message for `failed`, `expired` or `broken`. Five check errors in a row produce `broken`. | [s-2 s-4 s-9][s-9], [m-2][m-2], [m-3][m-3] |
| 8 | Monitor from a channel thread | Ask the leader in a channel where result sharing is on | Status and result stay in that thread. Nothing is posted at the top level of the channel. | [C1 public answer][c1a], [C1 ambiguous answer][c1b] |
| 9 | Restart the bridge | `gettomo bridge stop`, then `gettomo bridge start` | Monitors continue. A result already delivered is not sent again. | [s-1 s-5d][s-1], [m-1 m-5 m-10][m-1], [v-2][v-2] |
| 10 | Slack gives no answer or refuses | Nothing | GetTomo retries in place, moves to the owner DM, or marks the entry `(return unconfirmed)` or `(return not delivered)` in `monitors`. It never repeats an unconfirmed post. | [D3][d3], [E2c][e2c], [E3][e3], [s-5c][s-5c] |
| 11 | Stop the bridge during a post | `gettomo bridge stop` | The bridge waits up to 7 seconds for the post, then exits normally. | [overlapping stops][drain-a], [busy tick][drain-b] |
| 12 | More than 20 monitors | Add a 21st | `At most 20 monitors can be watching`. Other requests in the same plan still start. | [m-7][m-7], [l-4 l-6][l-4] |

## First run in a real workspace

Cases 1 and 3 come first. They show what only a real workspace can: the thread reply that is also broadcast to the DM, and how the status edits look. `bun --no-env-file run test:slack:live` posts and edits one thread reply in a real channel. It does not start a monitor or request a broadcast.

1. Pair Slack with `gettomo slack setup` and keep `gettomo bridge start` running. Install GitHub CLI on the bridge PATH and log in with access to the repository.
2. In the owner DM, send `watch github-pr-checks OWNER/REPO PR` for a pull request whose checks are still running.
3. While it runs, send an ordinary prompt as a new top-level message.
4. In a DM that targets a team, send "Tell me when GitHub deployment 42 in OWNER/REPO finishes" with a real deployment number.
5. After both end, send `monitors`.

Record these five observations:

- The status reply appears under the command and changes in place, with no extra messages.
- The return message shows in the thread and at the top level of the DM, once.
- The prompt from step 3 is answered while the monitor is still watching.
- The leader's answer hides the plan block and ends with a line such as `#m1 Deploy — watching (every 60s)`.
- `monitors` lists both entries without a `(return unconfirmed)` or `(return not delivered)` marker.

## Not working yet

| Case | What happens today |
| --- | --- |
| Discord | Monitors started elsewhere still run and appear in `gettomo monitor list`. Discord shows no monitor status or result. |
| Monitor commands in a thread or a channel | `watch`, `monitors` and `stop monitor` work only as a new top-level message in the owner DM. Anywhere else the text is an ordinary prompt. |
| Bridge ended abruptly | A check left behind can overlap one rerun after restart. Checks must be read-only and safe to repeat. |
| Slack answers HTTP 429 without a retry time | The post counts as unconfirmed and is not repeated. |
| Many stored monitors | Delivery records are not pruned, so each background pass costs more as monitors accumulate. |

## Evidence

| Check | Commit | Result |
| --- | --- | --- |
| [CI on `develop`](https://github.com/0xroylee/gettomo/actions/runs/53078779861) | `0df7daa` | All required jobs pass |
| `bun test ./tests/integration/monitors.test.ts` | `0df7daa` | 59 pass, 0 fail |
| `bun run test:slack:e2e` | `0df7daa` | 160 pass, 0 fail |
| Bounded model check reported in [#191](https://github.com/0xroylee/gettomo/pull/191) | `2ae92b1` | 11 bounded searches without an invariant failure, after four fixes |

The two test rows are local runs on macOS with a private temporary directory. The model check was not repeated for this page.

[s-1]: https://github.com/0xroylee/gettomo/blob/0df7daa074b2eab3e11b1da001518e4c90c1e378/tests/integration/slack.test.ts#L5181
[s-9]: https://github.com/0xroylee/gettomo/blob/0df7daa074b2eab3e11b1da001518e4c90c1e378/tests/integration/slack.test.ts#L5234
[s-2]: https://github.com/0xroylee/gettomo/blob/0df7daa074b2eab3e11b1da001518e4c90c1e378/tests/integration/slack.test.ts#L5314
[s-5c]: https://github.com/0xroylee/gettomo/blob/0df7daa074b2eab3e11b1da001518e4c90c1e378/tests/integration/slack.test.ts#L5493
[c2]: https://github.com/0xroylee/gettomo/blob/0df7daa074b2eab3e11b1da001518e4c90c1e378/tests/integration/slack.test.ts#L5627
[c4]: https://github.com/0xroylee/gettomo/blob/0df7daa074b2eab3e11b1da001518e4c90c1e378/tests/integration/slack.test.ts#L5678
[c1a]: https://github.com/0xroylee/gettomo/blob/0df7daa074b2eab3e11b1da001518e4c90c1e378/tests/integration/slack.test.ts#L5779
[c1b]: https://github.com/0xroylee/gettomo/blob/0df7daa074b2eab3e11b1da001518e4c90c1e378/tests/integration/slack.test.ts#L5808
[d3]: https://github.com/0xroylee/gettomo/blob/0df7daa074b2eab3e11b1da001518e4c90c1e378/tests/integration/slack.test.ts#L5825
[e2c]: https://github.com/0xroylee/gettomo/blob/0df7daa074b2eab3e11b1da001518e4c90c1e378/tests/integration/slack.test.ts#L5961
[e3]: https://github.com/0xroylee/gettomo/blob/0df7daa074b2eab3e11b1da001518e4c90c1e378/tests/integration/slack.test.ts#L5977
[v-8]: https://github.com/0xroylee/gettomo/blob/0df7daa074b2eab3e11b1da001518e4c90c1e378/tests/integration/slack.test.ts#L6081
[drain-a]: https://github.com/0xroylee/gettomo/blob/0df7daa074b2eab3e11b1da001518e4c90c1e378/tests/integration/slack.test.ts#L6511
[drain-b]: https://github.com/0xroylee/gettomo/blob/0df7daa074b2eab3e11b1da001518e4c90c1e378/tests/integration/slack.test.ts#L6531
[m-1]: https://github.com/0xroylee/gettomo/blob/0df7daa074b2eab3e11b1da001518e4c90c1e378/tests/integration/monitors.test.ts#L89
[m-2]: https://github.com/0xroylee/gettomo/blob/0df7daa074b2eab3e11b1da001518e4c90c1e378/tests/integration/monitors.test.ts#L131
[m-3]: https://github.com/0xroylee/gettomo/blob/0df7daa074b2eab3e11b1da001518e4c90c1e378/tests/integration/monitors.test.ts#L142
[m-7]: https://github.com/0xroylee/gettomo/blob/0df7daa074b2eab3e11b1da001518e4c90c1e378/tests/integration/monitors.test.ts#L195
[m-9]: https://github.com/0xroylee/gettomo/blob/0df7daa074b2eab3e11b1da001518e4c90c1e378/tests/integration/monitors.test.ts#L243
[k3]: https://github.com/0xroylee/gettomo/blob/0df7daa074b2eab3e11b1da001518e4c90c1e378/tests/integration/monitors.test.ts#L833
[l-1]: https://github.com/0xroylee/gettomo/blob/0df7daa074b2eab3e11b1da001518e4c90c1e378/tests/integration/monitors.test.ts#L952
[l-2]: https://github.com/0xroylee/gettomo/blob/0df7daa074b2eab3e11b1da001518e4c90c1e378/tests/integration/monitors.test.ts#L989
[l-4]: https://github.com/0xroylee/gettomo/blob/0df7daa074b2eab3e11b1da001518e4c90c1e378/tests/integration/monitors.test.ts#L1001
[l-5]: https://github.com/0xroylee/gettomo/blob/0df7daa074b2eab3e11b1da001518e4c90c1e378/tests/integration/monitors.test.ts#L1028
[v-2]: https://github.com/0xroylee/gettomo/blob/0df7daa074b2eab3e11b1da001518e4c90c1e378/tests/integration/monitors.test.ts#L1342
