import { existsSync } from "node:fs";
import { Effect } from "effect";
import {
  AgentRuntime,
  discoverSessions,
  FriendRegistry,
  Friends,
  FriendsError,
  HostEnv,
  Ledger,
  type RunQueue,
  Runs,
  type SessionSummary,
  type Blocker,
  isGroupTarget,
  runtimeLabel,
} from "@gettomo/core";
import { acquire, canonicalCwd, validCwd, type Job, type State } from "./state.ts";

type Services = AgentRuntime | HostEnv | FriendRegistry | Ledger | RunQueue;
export type Execute = <A>(effect: Effect.Effect<A, FriendsError, Services>) => Promise<A>;

const runtimeHost = AgentRuntime.use((runtime) => runtime.host());
const noWait = { wait: false, timeoutMs: 1000 };

const keyFor = (job: Job) => `daemon:${job.token}:${job.due}`;

function finish(
  state: State,
  job: Job,
  outcome: "sent" | "failed" | "uncertain",
  taskId: number | null,
) {
  const next =
    outcome === "sent" && job.period ? nextDue(job.due, job.period, Date.now()) : job.due;
  const status = outcome === "sent" && job.period ? "queued" : outcome;
  const note =
    outcome === "sent"
      ? null
      : taskId
        ? "Inspect gettomo task " + taskId
        : "Inspect gettomo tasks before rescheduling";
  state.db
    .transaction(() => {
      state.db.run("UPDATE jobs SET state=?,lastTask=?,due=?,note=? WHERE id=?", [
        status,
        taskId,
        next,
        note,
        job.id,
      ]);
      state.event(
        outcome,
        "Job #" + job.id + " · " + (outcome === "sent" ? "sent" : "check delivery"),
        job.target,
        taskId,
      );
    })
    .immediate();
}

// The GetTomo ledger can commit before the coordinator records the new deadline.
// Recover only a matching durable acknowledgement. Never replay an unknown send.
async function recover(state: State, execute: Execute, host: string) {
  for (const job of state.db
    .query<Job, [string]>("SELECT * FROM jobs WHERE state='sending' AND host=?")
    .all(host)) {
    const scope = job.source === null ? "ask:" + job.target : "resume:" + job.source;
    const record = await execute(
      Ledger.use((ledger) =>
        Effect.gen(function* () {
          const receipt = yield* ledger.receipt(scope, keyFor(job));
          if (!receipt) return null;
          yield* ledger.conversation(receipt.taskId);
          const task = yield* ledger.getTask(receipt.taskId);
          if (
            task.friend !== job.target ||
            isGroupTarget(task.target) ||
            task.host !== job.host ||
            task.prompt !== job.prompt ||
            task.parentId !== job.source ||
            (job.agent !== null && task.agentId !== job.agent)
          )
            return null;
          return { receipt, task };
        }),
      ),
    );
    const status = record?.receipt.status;
    // A crash can split the core receipt, link and task writes. Repair from
    // the original ID only. No prompt is passed to resume during recovery.
    if (
      status === "delivered" &&
      record &&
      (record.task.status === "dispatching" || record.task.status === "uncertain")
    ) {
      const task = record.task;
      try {
        await execute(Friends.resume({ taskId: task.id, ...noWait }));
      } catch (error) {
        if (!(error instanceof FriendsError) || error.code !== "uncertain") throw error;
        finish(state, job, "uncertain", task.id);
        continue;
      }
    }
    const verdict =
      status === "failed" || record?.task.status === "failed"
        ? "failed"
        : status === "delivered"
          ? "sent"
          : "uncertain";
    finish(state, job, verdict, record?.task.id ?? null);
  }
}

export function nextDue(due: number, period: number, now: number) {
  return due + (Math.floor(Math.max(0, now - due) / period) + 1) * period;
}

const matches = (session: SessionSummary, agentId: string, friend: string) =>
  session.agentId === agentId && session.friend === friend;

async function readiness(
  state: State,
  job: Job,
  rows: ReadonlyArray<SessionSummary>,
  execute: Execute,
  label: string,
) {
  const id = job.source ?? job.lastTask;
  if (id === null) return null;
  const task = await execute(
    Ledger.use((ledger) => ledger.conversation(id).pipe(Effect.andThen(ledger.getTask(id)))),
  );
  if (
    task.host !== job.host ||
    task.friend !== job.target ||
    isGroupTarget(task.target) ||
    (job.agent !== null && job.agent !== task.agentId)
  )
    throw new FriendsError({ code: "blocked", message: "Task binding changed" });
  const session = rows.find((s) => matches(s, task.agentId, task.friend));
  if (!session) return "Session is unavailable";
  if (session.status === "permission") return "Waiting for approval in " + label;
  if (session.status !== "idle" && session.status !== "closed")
    return "Session is " + session.status;
  const outstanding = await execute(Ledger.use((ledger) => ledger.unsettledOn(task.agentId, id)));
  if (outstanding) {
    const owned = state.db
      .query("SELECT id FROM jobs WHERE lastTask=? AND state='sent' AND agent=?")
      .get(outstanding.id, task.agentId);
    if (
      !owned ||
      outstanding.friend !== job.target ||
      isGroupTarget(outstanding.target) ||
      !["running", "needs-attention"].includes(outstanding.status)
    )
      return "Collect task #" + outstanding.id + " before continuing";
    const previous = await execute(
      Friends.resume({ taskId: outstanding.id, wait: true, timeoutMs: 1000 }),
    );
    if (previous.task.status !== "completed") return "Waiting for task #" + outstanding.id;
  }
  if (task.status === "completed") return null;
  if (task.status !== "running" && task.status !== "needs-attention") return "Inspect task #" + id;
  // Idle is not a completion receipt. Only collect a reply from the actual
  // individual task the owner authorized. Never settle a lead's assignments.
  const report = await execute(Friends.resume({ taskId: id, wait: true, timeoutMs: 1000 }));
  return report.task.status === "completed" ? null : "Waiting for task #" + id;
}

async function submit(
  state: State,
  job: Job,
  rows: ReadonlyArray<SessionSummary>,
  host: string,
  label: string,
  execute: Execute,
  stopping: () => boolean,
) {
  const { db } = state;
  let reason: string | null;
  try {
    if (job.host !== host) reason = "Waiting for the original " + label + " host";
    else if (!existsSync(job.cwd)) reason = "Working directory is unavailable";
    else reason = await readiness(state, job, rows, execute, label);
  } catch {
    reason = "Check the task, session and local data before continuing";
  }
  if (reason) {
    db.query(
      "UPDATE jobs SET state='waiting',note=? WHERE id=? AND state IN ('queued','waiting') AND note IS NOT ?",
    ).run(reason, job.id, reason);
    return;
  }
  if (stopping()) return;
  const claimed = db
    .query(
      "UPDATE jobs SET state='sending',note=NULL WHERE id=? AND due=? AND state IN ('queued','waiting')",
    )
    .run(job.id, job.due);
  if (!claimed.changes) return;
  const requestId = keyFor(job);
  try {
    const options = { ...noWait, requestId, prompt: job.prompt };
    const report = await execute(
      Effect.gen(function* () {
        const env = yield* HostEnv;
        if ((yield* runtimeHost) !== job.host)
          return yield* Effect.fail(
            new FriendsError({ code: "conflict", message: "Host changed" }),
          );
        if (job.source !== null) return yield* Friends.resume({ ...options, taskId: job.source });
        return yield* Friends.ask({ ...options, target: job.target }).pipe(
          Effect.provideService(HostEnv, { ...env, cwd: job.cwd }),
        );
      }),
    );
    const success =
      !report.error && report.task.status !== "failed" && report.task.status !== "uncertain";
    finish(
      state,
      job,
      success ? "sent" : report.task.status === "failed" ? "failed" : "uncertain",
      report.task.id,
    );
  } catch (error) {
    if (error instanceof FriendsError && error.code === "conflict") {
      db.run("UPDATE jobs SET state='waiting',note='Waiting for the original session' WHERE id=?", [
        job.id,
      ]);
    } else finish(state, job, "uncertain", null);
  }
}

// Advance queued group runs. Each step is idempotent: receipts find earlier sends, so a
// restart in the middle of a step never repeats one. A failing run never stops the others.
async function advanceRuns(state: State, execute: Execute, stopping: () => boolean) {
  const entries = await execute(Runs.listRuns);
  for (const entry of entries) {
    if (stopping()) return;
    if (entry._tag !== "Run") continue;
    const run = entry.run;
    const open =
      run.state === "queued" ||
      run.state === "starting" ||
      run.state === "active" ||
      (run.state === "cancelled" && run.note !== "closed");
    if (!open) continue;
    if (!existsSync(run.cwd)) continue;
    // Never send a run queued for another runtime or host. It waits for its own coordinator.
    if (!(await execute(Runs.ownsRun(run)))) continue;
    try {
      const after = await execute(Runs.stepRun(run.id));
      if (after.state !== run.state)
        state.event(
          "run",
          "Run #" + run.id + " @" + run.group + " · " + after.state,
          null,
          after.leadTask,
        );
    } catch (error) {
      const message = error instanceof FriendsError ? error.message : String(error);
      state.event(
        "run",
        "Run #" + run.id + " needs attention: " + message.slice(0, 200),
        null,
        run.leadTask,
      );
    }
  }
}

export type StartChannels = (
  home: string,
  next: (
    cursor: number,
    since: number,
  ) => { id: number; friend: string; task: number; kind: string } | null,
  blockers: () => readonly Blocker[] | null,
) => () => Promise<void>;

export async function runCoordinator(
  home: string,
  state: State,
  execute: Execute,
  reset: () => Promise<void>,
  intervalMs: number,
  stallMs: number,
  startChannels?: StartChannels,
) {
  const { db } = state;
  const cwd = canonicalCwd((await execute(HostEnv.use(Effect.succeed))).cwd);
  if (!validCwd(cwd)) throw new Error("invalid coordinator project directory");
  const instance = crypto.randomUUID();
  // Serialize lock acquisition and owner publication with status probes. A
  // replacement must never appear under the previous process's instance ID.
  const release = db
    .transaction(() => {
      const unlock = acquire(home);
      if (!unlock)
        throw new FriendsError({
          code: "conflict",
          message: "The GetTomo daemon is already running.",
        });
      try {
        db.run(
          "UPDATE control SET instance=?, pid=?,cwd=?,started=?,checked=NULL,problem=NULL,stopped=0",
          [instance, process.pid, cwd, Date.now()],
        );
        return unlock;
      } catch (error) {
        unlock();
        throw error;
      }
    })
    .immediate();
  let done = false;
  const stop = () => {
    done = true;
  };
  const stopping = () => done || Boolean(state.control().stopped);
  let dirty = true;
  let unsubscribe: (() => Promise<void>) | undefined;
  const disconnect = async () => {
    await unsubscribe?.().catch(() => undefined);
    unsubscribe = undefined;
    await reset();
  };
  let closeChannels: (() => Promise<void>) | undefined;
  try {
    closeChannels = startChannels?.(
      home,
      (cursor, since) =>
        db
          .query<{ id: number; friend: string; task: number; kind: string }, [number, number]>(
            `SELECT id,friend,task,kind FROM events e WHERE id>? AND at>? AND friend IS NOT NULL
            AND task IS NOT NULL AND kind IN ('permission','error','idle','unavailable','blocked','stalled')
            AND kind IS NOT (SELECT prior.kind FROM events prior WHERE prior.task=e.task AND prior.id<e.id
              AND prior.kind IN ('permission','error','idle','unavailable','running','stalled','blocked','unlisted') ORDER BY prior.id DESC LIMIT 1)
            ORDER BY id LIMIT 1`,
          )
          .get(cursor, since),
      () => {
        const control = state.control();
        return stopping() || !control.checked || control.problem ? null : state.blockers();
      },
    );
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    let nextScan = 0;
    let retries = 0;
    let nextJob = 0;
    let nextRuns = 0;
    const label = runtimeLabel((await execute(AgentRuntime.use(Effect.succeed))).name);
    while (!stopping()) {
      const control = state.control();
      const now = Date.now();
      const due =
        now >= nextJob &&
        db
          .query("SELECT id FROM jobs WHERE state IN ('queued','waiting') AND due<=? LIMIT 1")
          .get(now);
      if (now >= nextScan || (retries === 0 && (dirty || due || control.checked === null))) {
        dirty = false;
        try {
          if (!unsubscribe) {
            const runtime = await execute(AgentRuntime.use(Effect.succeed));
            if (runtime.subscribe)
              unsubscribe = await runtime.subscribe(() => {
                dirty = true;
              });
          }
          const host = await execute(runtimeHost);
          await recover(state, execute, host);
          const rows = (await execute(discoverSessions({ all: true, inbox: false }))).filter(
            (row) => row.friend !== null,
          );
          const group = control.groupName;
          const members = group
            ? new Set((await execute(FriendRegistry.use((reg) => reg.readGroup(group)))).members)
            : null;
          if (stopping()) break;
          state.refresh(
            members ? rows.filter((row) => row.friend && members.has(row.friend)) : rows,
            group,
            stallMs,
            label,
          );
          if (retries) state.event("reconnected", "Monitoring resumed");
          retries = 0;
          nextScan = Date.now() + intervalMs;
          if (due) {
            nextJob = now + 1000;
            const jobs = db
              .query<Job, [number]>(
                "SELECT * FROM jobs WHERE state IN ('queued','waiting') AND due<=? ORDER BY due,id",
              )
              .all(now);
            // The live view predates this pass. Never submit two prompts against
            // the same idle observation, even if the first is acknowledged quickly.
            const attempted = new Set<string>();
            for (const job of jobs) {
              if (job.agent) {
                if (attempted.has(job.agent)) continue;
                attempted.add(job.agent);
              }
              if (stopping()) break;
              await submit(state, job, rows, host, label, execute, stopping);
            }
          }
        } catch (error) {
          const problem =
            error instanceof FriendsError && error.code === "blocked"
              ? "Local data needs repair"
              : "Cannot refresh sessions. Check " + label + " and the watched group.";
          if (!retries) state.event("disconnected", problem);
          db.run("UPDATE control SET problem=?", [problem]);
          nextScan = Date.now() + Math.min(30000, 1000 * 2 ** Math.min(retries++, 5));
          await disconnect();
        }
      }
      // Runs share the coordinator's connection but not its scan cadence.
      if (retries === 0 && control.checked !== null && Date.now() >= nextRuns && !stopping()) {
        nextRuns = Date.now() + 2000;
        await advanceRuns(state, execute, stopping).catch((error) =>
          state.event("run", "Cannot read queued runs: " + String(error).slice(0, 200)),
        );
      }
      await Bun.sleep(250);
    }
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    let released = false;
    try {
      await closeChannels?.().catch(() => undefined);
      await disconnect();
      db.transaction(() => {
        db.run("UPDATE control SET instance=NULL,pid=NULL,cwd=NULL,stopped=0 WHERE instance=?", [
          instance,
        ]);
        release();
        released = true;
      }).immediate();
    } finally {
      if (!released) release();
    }
  }
}
