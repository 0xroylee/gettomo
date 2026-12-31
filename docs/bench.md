# Compare teammates and review task outcomes

## Compare replies

Choose at least two existing teammates. Each receives the same request in a fresh session, in the order listed. Each keeps its own model, role and memory. To compare models alone, give the teammates matching roles and memory. Each turn can incur provider charges.

```sh
gettomo bench "Which file defines the CLI commands?" --friends max,alex \
  --check 'grep -Fq apps/cli/src/cli.ts' --json
```

By default, GetTomo requests read-only access from the runtime. Each check runs once in a fresh empty temporary directory with the reply on standard input. GetTomo removes that directory after the check. Your runtime controls agent permissions.

## Compare code changes

From a Git checkout, use a [runtime that supports worktrees](terminal-runtimes.md#worktrees) and opt into editing.

```sh
gettomo bench "Fix the login redirect" --friends max,luna --edit \
  --check 'bun test ./tests/login.test.ts'
```

Each teammate starts from the same committed HEAD in a separate worktree. Uncommitted changes and installed dependencies in the original checkout stay there. GetTomo verifies the task, session and worktree before running the check in that worktree. The worktrees remain available for inspection. Use `gettomo task <id>` to review a turn.

**Only use trusted checks.** GetTomo invokes `/bin/sh -c` with your permissions and environment. A check can run generated code, access secrets or modify files outside the worktree. Worktrees and temporary directories provide no sandbox. A check that changes a worktree can affect later delivery.

## Read the comparison

Each row identifies the teammate, model, task ID and status. Wall time includes the turn and check. Retries count additional recorded delivery attempts. The file count covers tracked changes from the base and untracked files before the check, with ignored and excluded files omitted. A dash or JSON `null` means unavailable.

| Outcome | Meaning |
| --- | --- |
| `pass` | The check exited zero. |
| `fail` | The check failed or was interrupted. |
| `unchecked` | The turn completed without a check. |
| `incomplete` | The turn or workspace could not be verified, or the turn or check could not finish normally. |

Any failed or incomplete trial makes the comparison exit 1. Later candidates still run. The default wait is 600 seconds per turn and separately per check. Change it with `--timeout <seconds>`. A timed-out agent may still be working. Inspect the task before starting another trial.

The comparison omits prompts, replies and check logs. GetTomo records the turns in its normal local ledger and excludes benchmark sessions from automatic reuse. Check results belong to the comparison only. Save `--json` output to retain them.

## Review improvements

```sh
gettomo optimize
gettomo optimize max --json
gettomo optimize @engineering
```

This command reads local task history and profiles without contacting a model or applying changes. A team filter follows the original team request, including delegated work. A teammate filter covers that teammate across teams and direct sessions.

Review the cited tasks first. A running or dispatching task with no ledger update in ten minutes is a **possible stall**. A permission pause, uncertain delivery or provider outage may require owner action. Retries include repeat delivery attempts and replaced assignments. A completed turn alone says nothing about code quality.

| Proposal | Owner review |
| --- | --- |
| Role | Use `gettomo edit max --file role` to add a useful instruction. |
| Duplicate memory | Preview with `gettomo memory compact max`. Review the lines before using the separate approval code. |
| Project note | Confirm the affected project first. Task history spans projects. From that checkout, use `gettomo notes add "<reviewed text>"` to share a note. |
| Model | Check availability with `gettomo models` and compare the suggested model on a similar task. Use `gettomo set max model <provider/model>` to change future sessions. |

A model suggestion requires at least two failures and more failures than completions on the current model. An alternative must have more completions than failures for that teammate. Only confirmed deliveries to fresh individual sessions with a recorded model count. Different tasks and provider conditions can explain the difference.
