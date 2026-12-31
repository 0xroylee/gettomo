import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentRuntime,
  delivered,
  failWith,
  FriendRegistry,
  Friends,
  FriendsError,
  HostEnv,
  Ledger,
  nameProblem,
  proposeOptimizations,
  sessionAccess,
  status,
  type ErrorCode,
  type TaskStatus,
} from "@gettomo/core";
import { withoutGitLocation } from "@gettomo/platform";
import { sourceCheckout } from "@gettomo/runtimes";
import { Effect } from "effect";
import { UsageError } from "./args.ts";
import { type CliIo, type Command, waitOptions } from "./cli-context.ts";
import { inline } from "./theme.ts";

const outcome = {
  pass: "pass",
  fail: "fail",
  unchecked: "unchecked",
  incomplete: "incomplete",
} as const;

interface Trial {
  friend: string;
  model: string;
  taskId: number | null;
  status: TaskStatus | null;
  outcome: (typeof outcome)[keyof typeof outcome];
  error: ErrorCode | null;
  wallMs: number;
  retries: number | null;
  changedFiles: number | null;
  checkExitCode: number | null;
}

const checkout = (io: CliIo) =>
  Effect.try({
    try: () => sourceCheckout(io.env, io.cwd),
    catch: (error) =>
      error instanceof FriendsError
        ? error
        : new FriendsError({ code: "blocked", message: "Cannot resolve the benchmark checkout." }),
  });

// The owner supplies the command. Never interpolate model output into shell source.
function runCheck(
  io: CliIo,
  command: string,
  reply: string,
  path: string | undefined,
  timeout: number,
) {
  const cwd = path ?? mkdtempSync(join(tmpdir(), "gettomo-bench-"));
  try {
    const check = Bun.spawnSync(["/bin/sh", "-c", command], {
      cwd,
      env: withoutGitLocation(io.env),
      stdin: Buffer.from(reply),
      stdout: "ignore",
      stderr: "ignore",
      timeout,
    });
    return check.signalCode ? null : check.exitCode;
  } finally {
    if (path === undefined) rmSync(cwd, { recursive: true, force: true });
  }
}

const bench: Command = {
  flags: { values: ["friends", "check", "timeout"], booleans: ["edit"] },
  help: "bench",
  run: (parsed, io, exec) => {
    const prompt = parsed.positionals.join(" ");
    const names = (parsed.values.get("friends") ?? "").split(",").map((x) => x.trim());
    const check = parsed.values.get("check");
    const edit = parsed.booleans.has("edit");
    const options = waitOptions(parsed);
    if (
      !prompt.trim() ||
      names.length < 2 ||
      names.some((n) => nameProblem("friend", n)) ||
      new Set(names).size !== names.length
    )
      throw new UsageError(
        "bench needs a prompt and --friends with at least two distinct teammate names",
      );
    if (check !== undefined && (!check.trim() || check.includes("\0")))
      throw new UsageError("--check needs a nonempty command");
    if (options.timeoutMs < 1 || options.timeoutMs > 2147483647)
      throw new UsageError("--timeout must fit in 1 to 2147483647 milliseconds");

    return exec(
      Effect.gen(function* () {
        const runtime = yield* AgentRuntime;
        const registry = yield* FriendRegistry;
        const ledger = yield* Ledger;
        const host = yield* HostEnv;
        if (edit && (!runtime.editing || !runtime.workspaceChanges || !runtime.verifyWorkspace))
          return yield* failWith(
            "unavailable",
            "--edit needs a local runtime with verified Git worktrees.",
          );
        const base = edit ? yield* checkout(io) : null;
        const candidates = [];
        for (const name of names) {
          const profile = yield* registry.readFriend(name);
          candidates.push({ friend: name, model: profile.model });
        }

        const paths = new Set<string>();
        const trials: Trial[] = [];
        for (const { friend, model } of candidates) {
          const start = performance.now();
          const trial: Trial = {
            friend,
            model,
            taskId: null,
            status: null,
            outcome: outcome.incomplete,
            error: null,
            wallMs: 0,
            retries: null,
            changedFiles: null,
            checkExitCode: null,
          };
          const result = yield* Effect.result(
            Effect.gen(function* () {
              if (base) {
                const now = yield* checkout(io);
                if (base.source !== now.source || base.repo !== now.repo || base.base !== now.base)
                  return yield* failWith("conflict", "The benchmark checkout changed.");
              }
              const report = yield* Friends.ask({
                target: friend,
                prompt,
                edit,
                requestId: "bench:" + host.newId(),
                ...options,
              });
              const task = report.task;
              trial.taskId = task.id;
              trial.status = task.status;
              const receipt = yield* ledger.receipt(task.requestScope, task.requestId);
              if (
                receipt?.taskId === task.id &&
                receipt.agentId === task.agentId &&
                receipt.attempts > 0
              )
                trial.retries = receipt.attempts - 1;
              if (report.error || task.status !== status.completed || !delivered(task, receipt)) {
                trial.error =
                  report.error?.code ?? (task.status === status.failed ? "failed" : "uncertain");
                return;
              }
              const session = yield* ledger.session(task.agentId);
              if (
                session?.taskId !== task.id ||
                session.host !== task.host ||
                session.friend !== friend
              )
                return yield* failWith("blocked", "Cannot verify the trial session.");
              trial.model = session.model;
              let path: string | undefined;
              if (base) {
                const { workspace } = yield* Friends.deliverable(task.id);
                if (
                  workspace.source !== base.source ||
                  workspace.base !== base.base ||
                  workspace.path === base.source ||
                  paths.has(workspace.path)
                )
                  return yield* failWith(
                    "blocked",
                    "The trial workspace does not match the benchmark.",
                  );
                path = workspace.path;
                paths.add(path);
                trial.changedFiles = (yield* runtime.workspaceChanges!(workspace)).length;
              }
              if (check === undefined) {
                trial.outcome = outcome.unchecked;
                return;
              }
              trial.checkExitCode = yield* Effect.try({
                try: () => runCheck(io, check, task.result ?? "", path, options.timeoutMs),
                catch: () =>
                  new FriendsError({ code: "failed", message: "Cannot run the benchmark check." }),
              });
              trial.outcome = trial.checkExitCode === 0 ? outcome.pass : outcome.fail;
            }),
          );
          if (result._tag === "Failure") trial.error = result.failure.code;
          trial.wallMs = Math.round(performance.now() - start);
          trials.push(trial);
        }
        const data = {
          runtime: runtime.name,
          access: edit ? sessionAccess.edit : sessionAccess.readOnly,
          base: base?.base ?? null,
          trials,
        };
        const lines = trials.map((t) =>
          [
            t.friend,
            inline(t.model),
            t.taskId === null ? "no task" : "#" + t.taskId,
            t.status ?? "-",
            t.outcome,
            t.wallMs + "ms",
            "retries=" + (t.retries ?? "-"),
            "files=" + (t.changedFiles ?? "-"),
            ...(t.error ? [t.error] : []),
          ].join("  "),
        );
        return {
          data,
          text: lines.join("\n") + "\n",
          exitCode: trials.some(
            (t) => t.outcome === outcome.fail || t.outcome === outcome.incomplete,
          )
            ? 1
            : 0,
        };
      }),
    );
  },
};

const optimize: Command = {
  flags: {},
  help: "optimize",
  run: (parsed, _io, exec) => {
    if (parsed.positionals.length > 1)
      throw new UsageError("usage: gettomo optimize [<teammate|@team>]");
    return exec(proposeOptimizations(parsed.positionals[0])).pipe(
      Effect.map((data) => {
        const lines = ["Owner review only. No changes applied."];
        if (data.unreadable) lines.push("Unreadable tasks skipped: " + data.unreadable);
        if (!data.friends.length) lines.push("No matching issues found.");
        for (const { friend, evidence, proposals, warnings } of data.friends) {
          lines.push(friend);
          const labels = {
            failed: "Failed",
            unconfirmedFailures: "Delivery unconfirmed",
            possibleStalls: "Possible stalls",
            retried: "Retried",
            attention: "Needs attention",
          };
          for (const [kind, ids] of Object.entries(evidence))
            if (ids.length)
              lines.push(
                "  " +
                  labels[kind as keyof typeof labels] +
                  "  " +
                  ids.map((id) => "#" + id).join(", "),
              );
          for (const proposal of proposals)
            lines.push(
              "  " +
                proposal.file +
                "  " +
                inline(proposal.change) +
                "  [" +
                proposal.taskIds.map((id) => "#" + id).join(", ") +
                "]",
            );
          lines.push(...warnings.map((w) => "  " + w));
        }
        return { data, text: lines.join("\n") + "\n" };
      }),
    );
  },
};

export const evaluationCommands: Record<string, Command> = { bench, optimize };
