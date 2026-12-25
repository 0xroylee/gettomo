import { existsSync } from "node:fs";
import { Effect } from "effect";
import {
  AgentRuntime,
  discoverSessions,
  type FriendRegistry,
  FriendsError,
  HostEnv,
  type Ledger,
  type RunQueue,
  Runs,
  type SessionSummary,
  type Blocker,
  runtimeLabel,
} from "@gettomo/core";
import { acquire, canonicalCwd, validCwd, type State } from "./state.ts";

type Services = AgentRuntime | HostEnv | FriendRegistry | Ledger | RunQueue;
export type Execute = <A>(effect: Effect.Effect<A, FriendsError, Services>) => Promise<A>;

export type StartChannels = (
  home: string,
  blockers: () => readonly Blocker[] | null,
) => () => Promise<void>;

function toLiveBlockers(rows: ReadonlyArray<SessionSummary>, now: number): Blocker[] {
  const blockers: Blocker[] = [];
  for (const row of rows) {
    if (!row.friend || row.taskId === null) continue;
    const blocked =
      row.status === "idle" && (row.taskStatus === "uncertain" || row.taskStatus === "failed");
    const kind = blocked ? "blocked" : row.status;
    if (kind !== "permission" && kind !== "error" && kind !== "unavailable" && kind !== "blocked")
      continue;
    blockers.push({
      agent: row.agentId,
      host: row.host,
      friend: row.friend,
      task: row.taskId,
      kind,
      message: row.action ?? kind,
      at: now,
    });
  }
  return blockers;
}

// Advance queued team runs. Each step is idempotent: receipts find earlier sends, so a
// restart in the middle of a step never repeats one. A failing run never stops the others.
async function advanceRuns(execute: Execute, stopping: () => boolean) {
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
    if (!open || !existsSync(run.cwd)) continue;
    if (!(await execute(Runs.ownsRun(run)))) continue;
    await execute(Runs.stepRun(run.id)).catch(() => undefined);
  }
}

export async function runCoordinator(
  home: string,
  state: State,
  execute: Execute,
  reset: () => Promise<void>,
  intervalMs: number,
  startChannels?: StartChannels,
) {
  const { db } = state;
  const cwd = canonicalCwd((await execute(HostEnv.use(Effect.succeed))).cwd);
  if (!validCwd(cwd)) throw new Error("invalid bridge project directory");
  const instance = crypto.randomUUID();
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
          "UPDATE control SET instance=?,pid=?,cwd=?,started=?,checked=NULL,problem=NULL,stopped=0",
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
  let liveBlockers: readonly Blocker[] | null = null;
  let unsubscribe: (() => Promise<void>) | undefined;
  const disconnect = async () => {
    await unsubscribe?.().catch(() => undefined);
    unsubscribe = undefined;
    await reset();
  };
  let closeChannels: (() => Promise<void>) | undefined;
  try {
    closeChannels = startChannels?.(home, () => (stopping() ? null : liveBlockers));
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    let nextScan = 0;
    let retries = 0;
    let nextRuns = 0;
    const label = runtimeLabel((await execute(AgentRuntime.use(Effect.succeed))).name);
    while (!stopping()) {
      const control = state.control();
      const now = Date.now();
      if (now >= nextScan || (retries === 0 && (dirty || control.checked === null))) {
        dirty = false;
        try {
          if (!unsubscribe) {
            const runtime = await execute(AgentRuntime.use(Effect.succeed));
            if (runtime.subscribe)
              unsubscribe = await runtime.subscribe(() => {
                dirty = true;
              });
          }
          const rows = await execute(discoverSessions({ all: true, inbox: false }));
          if (stopping()) break;
          const scannedAt = Date.now();
          liveBlockers = toLiveBlockers(rows, scannedAt);
          db.run("UPDATE control SET checked=?,problem=NULL", [scannedAt]);
          retries = 0;
          nextScan = scannedAt + intervalMs;
        } catch (error) {
          liveBlockers = null;
          const problem =
            error instanceof FriendsError && error.code === "blocked"
              ? "Local data needs repair"
              : "Cannot refresh sessions. Check " + label + ".";
          db.run("UPDATE control SET problem=?", [problem]);
          nextScan = Date.now() + Math.min(30000, 1000 * 2 ** Math.min(retries++, 5));
          await disconnect();
        }
      }
      if (
        retries === 0 &&
        state.control().checked !== null &&
        Date.now() >= nextRuns &&
        !stopping()
      ) {
        nextRuns = Date.now() + 2000;
        await advanceRuns(execute, stopping).catch(() => undefined);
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
