import { readSync, writeSync } from "node:fs";
import { join } from "node:path";
import {
  briefingText,
  dailyBriefing,
  exitCodeFor,
  Friends,
  FriendsError,
  planRoute,
  Runs,
  suggestWork,
} from "@gettomo/core";
import {
  type DeliveryPreview,
  previewDelivery,
  verifyDelivery,
  publishDelivery,
  deliveryTarget,
  publishedDelivery,
} from "@gettomo/runtimes";
import { Effect } from "effect";
import { UsageError } from "./args.ts";
import { formatRoute, formatRun, formatRuns, formatTaskDetail, formatTasks } from "./format.ts";
import { NAME } from "./help.ts";
import { sanitizeTerminalText } from "./theme.ts";
import {
  type Command,
  dataHome,
  exactly,
  limitOption,
  positiveId,
  turnOutput,
  waitOptions,
  withSpinner,
} from "./cli-context.ts";

// A standalone worker can fence a synchronous publisher. EOF or a lost worker stops the write.
function confirmWrite() {
  writeSync(2, "gettomo:verify-write\n");
  const ack = Buffer.alloc(1);
  if (readSync(0, ack, 0, 1, null) !== 1 || ack.toString() !== "y")
    throw new FriendsError({
      code: "blocked",
      message: "Publication ownership could not be verified.",
    });
}

const formatDelivery = (p: DeliveryPreview) => {
  const lines = [
    `Task #${p.task} by ${p.friend}`,
    `  Repository: github.com/${p.repo} (remote ${p.remote})`,
    `  Base:       ${p.base} at ${p.baseHead.slice(0, 12)}; the work starts from ${p.from.slice(0, 12)}`,
    `  Branch:     ${p.branch}${p.remoteBranch ? ` (exists at ${p.remoteBranch.slice(0, 12)})` : " (new)"}`,
    `  Title:      ${p.title}`,
    `  Worktree:   ${p.worktree}`,
    `  Checks:     ${p.checks.join("; ")}`,
    ...p.pullRequests.map(
      (pr) => `  Pull request #${pr.number} (${pr.state.toLowerCase()}): ${pr.url}`,
    ),
    "",
    `Files to publish (${p.files.length}):`,
    ...p.files.map((f) => `  ${f.status}  ${f.path}`),
  ];
  if (p.excluded.length)
    lines.push(
      "",
      "Kept out (stay in the worktree):",
      ...p.excluded.map((e) => `  ${e.path}  (${e.reason})`),
    );
  if (p.ignored.length)
    lines.push(
      "",
      "Ignored by Git (stay in the worktree):",
      ...p.ignored.map((path) => `  ${path}`),
    );
  lines.push(
    "",
    p.stat,
    "",
    `Approval code: ${p.approval}`,
    `Publish with the same options plus --approve ${p.approval}`,
    "",
  );
  return lines.join("\n");
};

export const workCommands: Record<string, Command> = {
  deliver: {
    flags: {
      values: [
        "approve",
        "base",
        "remote",
        "branch",
        "title",
        "commit",
        "tree",
        "repo",
        "pr",
        "onto",
      ],
      lists: ["check"],
    },
    help: "deliver",
    run: (parsed, io, exec) => {
      const [sub, first, ...rest] = parsed.positionals;
      const prOption = parsed.values.get("pr");
      let proposal: { title: string; body: string } | undefined;
      if (prOption !== undefined && !(sub === "verify" && prOption === "record")) {
        if (sub !== "publish" || io.env["GETTOMO_GUARD_WRITES"] !== "1")
          throw new UsageError("--pr requires verify --pr record or guarded publication.");
        try {
          const { title, body } = JSON.parse(prOption);
          if (
            typeof title !== "string" ||
            !title.trim() ||
            /[\r\n]/.test(title) ||
            typeof body !== "string" ||
            !body.trim()
          )
            throw Error();
          proposal = { title, body };
        } catch {
          throw new UsageError("Invalid pull request proposal.");
        }
      }
      if (sub === "status" || sub === "target") {
        const required = (key: string) => {
          const value = parsed.values.get(key);
          if (!value) throw new UsageError("Missing --" + key);
          return value;
        };
        if (
          first ||
          rest.length ||
          parsed.values.has("approve") ||
          parsed.values.has("onto") ||
          parsed.values.has("remote") ||
          parsed.values.has("title") ||
          parsed.lists.has("check")
        )
          throw new UsageError("Check deliver " + sub + " options.");
        const expected = {
          repo: required("repo"),
          base: required("base"),
          commit: required("commit"),
          tree: required("tree"),
        };
        const branch = sub === "status" ? required("branch") : undefined;
        if (!branch && parsed.values.has("branch"))
          throw new UsageError("Check deliver target options.");
        return Effect.try({
          try: () => {
            if (!branch) {
              const data = deliveryTarget(io.env, io.cwd, expected);
              return { data, text: data.from + " → " + data.baseHead + "\n" };
            }
            const pr = publishedDelivery(io.env, io.cwd, { ...expected, branch });
            return { data: { pr }, text: (pr?.url ?? "No matching pull request.") + "\n" };
          },
          catch: (e) =>
            e instanceof FriendsError
              ? e
              : new FriendsError({ code: "failed", message: "Cannot verify pull request." }),
        });
      }
      const onto = parsed.values.get("onto");
      const tree = parsed.values.get("tree");
      if (
        parsed.values.has("repo") ||
        (onto === undefined) !== (tree === undefined) ||
        (parsed.values.has("commit") && sub !== "publish")
      )
        throw new UsageError("Check deliver options.");
      if ((sub !== "preview" && sub !== "verify" && sub !== "publish") || rest.length)
        throw new UsageError(
          `usage: ${NAME} deliver preview|verify|publish <task> --check "<command>"`,
        );
      const id = positiveId(first, "<task>");
      const approval = parsed.values.get("approve");
      if (sub === "publish" && !approval)
        throw new UsageError(
          `deliver publish needs --approve <code> from '${NAME} deliver preview ${id}'`,
        );
      if (sub !== "publish" && approval !== undefined)
        throw new UsageError("--approve only applies to deliver publish");
      return exec(Friends.deliverable(id)).pipe(
        Effect.flatMap(({ task, workspace }) =>
          Effect.try({
            try: () => {
              const request = {
                task,
                workspace,
                checks: parsed.lists.get("check") ?? [],
                base: parsed.values.get("base"),
                remote: parsed.values.get("remote"),
                branch: parsed.values.get("branch"),
                title: parsed.values.get("title"),
                env: io.env,
                evidence: join(dataHome(parsed, io), "deliveries"),
                replay: onto !== undefined && tree !== undefined ? { onto, tree } : undefined,
                expectedCommit: parsed.values.get("commit"),
                beforeWrite: io.env["GETTOMO_GUARD_WRITES"] === "1" ? confirmWrite : undefined,
              };
              if (sub === "preview") {
                const preview = previewDelivery(request);
                return { data: preview, text: formatDelivery(preview) };
              }
              if (sub === "verify") {
                const verified = verifyDelivery(request, prOption === "record");
                return {
                  data: verified,
                  text:
                    "Checks passed on " + verified.commit + "\n" + formatDelivery(verified.preview),
                };
              }
              const result = publishDelivery(request, approval!, proposal);
              return {
                data: result,
                text:
                  `Checks passed on ${result.commit.slice(0, 12)}: ${result.checks.map((c) => c.command).join("; ")} (the pull request names only their digest)\n` +
                  `Branch ${result.preview.branch} on ${result.preview.repo}: ${result.push === "created" ? "pushed" : "already pushed"}.\n` +
                  `Pull request #${result.pr.number} ${result.pr.action === "created" ? "opened" : "already open"}: ${result.pr.url}\n` +
                  "Review and merge it on GitHub; gettomo never merges.\n",
              };
            },
            catch: (error) =>
              error instanceof FriendsError
                ? error
                : new FriendsError({ code: "failed", message: String(error) }),
          }),
        ),
      );
    },
  },
  run: {
    flags: { values: ["limit", "request-id", "to"] },
    help: "run",
    run: (parsed, _io, exec, _reset, themes) => {
      const [sub, first, ...rest] = parsed.positionals;
      const extra = (allowed: string[]) => {
        for (const flag of ["limit", "request-id", "to"])
          if (parsed.values.has(flag) && !allowed.includes(flag))
            throw new UsageError(`--${flag} does not apply to run ${sub}`);
      };
      const show = (id: number) =>
        exec(Runs.runView(id)).pipe(
          Effect.map((view) => ({ data: view, text: formatRun(view, themes.stdout) })),
        );
      switch (sub) {
        case "add": {
          extra(["limit", "request-id"]);
          if (!first || !rest.length)
            throw new UsageError(`usage: ${NAME} run add @team "<prompt>" [--limit N]`);
          return exec(
            Runs.submitRun({
              group: first,
              prompt: rest.join(" "),
              limit: limitOption(parsed),
              requestId: parsed.values.get("request-id"),
              reservedPrefix: Runs.SDK_PREFIX,
            }),
          ).pipe(
            Effect.map((added) => ({
              data: added,
              text:
                (added._tag === "Existing" ? "Already queued as" : "Queued") +
                ` run #${added.run.id} for @${added.run.group} (limit ${added.run.limit}, ${added.run.state}).\n` +
                `The daemon starts it; or run '${NAME} run step ${added.run.id}'. Progress: '${NAME} run show ${added.run.id}'.\n`,
            })),
          );
        }
        case "list":
          extra([]);
          if (first !== undefined) throw new UsageError(`usage: ${NAME} run list`);
          return exec(Runs.listRuns).pipe(
            Effect.map((entries) => ({ data: entries, text: formatRuns(entries, themes.stdout) })),
          );
        case "show":
        case "step": {
          extra([]);
          if (rest.length) throw new UsageError(`usage: ${NAME} run ${sub} <run>`);
          const id = positiveId(first, "<run>");
          if (sub === "show") return show(id);
          return exec(Runs.stepRun(id, 1000)).pipe(Effect.flatMap(() => show(id)));
        }
        case "cancel": {
          extra([]);
          if (rest.length > 1) throw new UsageError(`usage: ${NAME} run cancel <run> [<member>]`);
          const id = positiveId(first, "<run>");
          return exec(Runs.cancelRun(id, rest[0])).pipe(
            Effect.map((result) => ({
              data: result,
              text:
                `Run #${id}: ${result.run.state}. ` +
                (result.cancelled.length
                  ? `Cancelled unsent assignment${result.cancelled.length === 1 ? "" : "s"} ${result.cancelled.map((o) => "#" + o).join(", ")}. `
                  : "") +
                (result.kept.filter((k) => k.state !== "cancelled").length
                  ? "Already sent work keeps running: " +
                    result.kept
                      .filter((k) => k.state !== "cancelled")
                      .map((k) => `${k.member} ${k.taskId ? "#" + k.taskId : ""} ${k.state}`.trim())
                      .join(", ") +
                    "."
                  : "") +
                "\n",
            })),
          );
        }
        case "retry": {
          extra(["to", "request-id"]);
          if (!first || rest.length !== 1)
            throw new UsageError(
              `usage: ${NAME} run retry <run> <member> [--to <teammate>] [--request-id <id>]`,
            );
          const id = positiveId(first, "<run>");
          return exec(
            Runs.retryRun(id, rest[0]!, parsed.values.get("to"), parsed.values.get("request-id")),
          ).pipe(
            Effect.map((result) => ({
              exitCode: result.result.error ? exitCodeFor(result.result.error.code) : 0,
              data: result,
              text: `Run #${id}: retried task #${result.retried} as task #${result.result.task.id} → ${result.member} (${result.result.task.status}).\n`,
              stderr: result.result.error
                ? `${themes.stderr.paint(
                    result.result.error.code === "uncertain" ? "signal" : "forge",
                    `${NAME}:`,
                  )} ${
                    themes.stderr.rich
                      ? sanitizeTerminalText(result.result.error.message)
                      : result.result.error.message
                  }\n`
                : "",
            })),
          );
        }
        default:
          throw new UsageError(`usage: ${NAME} run add|list|show|step|cancel|retry ...`);
      }
    },
  },
  ask: {
    flags: {
      values: ["request-id", "timeout", "limit", "skill"],
      booleans: ["no-wait", "reuse", "edit", "edit-workers", "stdin"],
    },
    help: "ask",
    run: (parsed, io, exec, _reset, themes) => {
      const [target, ...words] = parsed.positionals;
      if (target === undefined || words.length === 0) {
        throw new UsageError(`usage: ${NAME} ask <teammate|@team> <prompt>`);
      }
      const options = waitOptions(parsed);
      return withSpinner(
        exec(
          Friends.ask({
            skill: parsed.values.get("skill"),
            reuse: parsed.booleans.has("reuse"),
            edit: parsed.booleans.has("edit"),
            editWorkers: parsed.booleans.has("edit-workers"),
            target,
            prompt: words.join(" "),
            requestId: parsed.values.get("request-id"),
            ...options,
          }),
        ),
        target,
        options.wait,
        io,
        themes.stderr,
      ).pipe(Effect.map((report) => turnOutput(report, themes.stdout, themes.stderr)));
    },
  },
  tasks: {
    flags: {},
    help: "tasks",
    run: (parsed, _io, exec, _reset, themes) => {
      exactly(parsed, 0, "tasks");
      return exec(Friends.listTasks).pipe(
        Effect.map((entries) => ({ data: entries, text: formatTasks(entries, themes.stdout) })),
      );
    },
  },
  task: {
    flags: { booleans: ["handoff"] },
    help: "task",
    run: (parsed, _io, exec, _reset, themes) => {
      const [id] = exactly(parsed, 1, "task <id>");
      const taskId = positiveId(id, "<id>");
      if (parsed.booleans.has("handoff"))
        return exec(Friends.taskHandoff(taskId)).pipe(
          Effect.map((data) => ({ data, text: JSON.stringify(data) + "\n" })),
        );
      return exec(Friends.taskDetail(taskId)).pipe(
        Effect.map((detail) => ({ data: detail, text: formatTaskDetail(detail, themes.stdout) })),
      );
    },
  },
  suggest: {
    flags: {},
    help: "suggest",
    run: (parsed, _io, exec) =>
      exec(suggestWork(parsed.positionals.join(" "))).pipe(
        Effect.map((data) => ({
          data,
          text:
            [
              data.reason,
              ...(data.decision === "session"
                ? [
                    "Continue with gettomo resume " +
                      data.taskId +
                      " <prompt> (" +
                      data.friend +
                      ")",
                  ]
                : data.decision === "friend"
                  ? ["Start with gettomo ask " + data.friend + " <prompt>"]
                  : data.taskId
                    ? ["Inspect with gettomo task " + data.taskId]
                    : []),
            ].join("\n") + "\n",
        })),
      ),
  },
  briefing: {
    flags: {},
    help: "briefing",
    run: (parsed, _io, exec) => {
      exactly(parsed, 0, "briefing");
      return exec(dailyBriefing).pipe(
        Effect.map((data) => ({ data, text: briefingText(data) + "\n" })),
      );
    },
  },
  route: {
    flags: { values: ["request-id", "timeout"], booleans: ["send", "no-wait"] },
    help: "route",
    run: (parsed, io, exec, _reset, themes) => {
      const [target, ...words] = parsed.positionals;
      const prompt = words.join(" ");
      if (!target || !prompt.trim())
        throw new UsageError("usage: gettomo route <teammate|@team> <prompt> [--send]");
      if (parsed.booleans.has("send")) {
        const options = waitOptions(parsed);
        return withSpinner(
          exec(
            Friends.route({
              target,
              prompt,
              requestId: parsed.values.get("request-id"),
              ...options,
            }),
          ),
          target,
          options.wait,
          io,
          themes.stderr,
        ).pipe(Effect.map((report) => turnOutput(report, themes.stdout, themes.stderr)));
      }
      if (
        parsed.values.has("request-id") ||
        parsed.values.has("timeout") ||
        parsed.booleans.has("no-wait")
      )
        throw new UsageError("delivery options require --send");
      return exec(planRoute(target, prompt)).pipe(
        Effect.map((plan) => ({ data: plan, text: formatRoute(plan) })),
      );
    },
  },
  resume: {
    flags: {
      values: ["request-id", "timeout", "limit"],
      booleans: ["no-wait", "edit", "edit-workers", "stdin"],
    },
    help: "resume",
    run: (parsed, io, exec, _reset, themes) => {
      const [id, ...words] = parsed.positionals;
      const taskId = positiveId(id, "<id>");
      const options = waitOptions(parsed);
      return withSpinner(
        exec(
          Friends.resume({
            taskId,
            prompt: words.length === 0 ? undefined : words.join(" "),
            edit: parsed.booleans.has("edit"),
            editWorkers: parsed.booleans.has("edit-workers"),
            requestId: parsed.values.get("request-id"),
            ...options,
          }),
        ),
        `#${taskId}`,
        options.wait,
        io,
        themes.stderr,
      ).pipe(Effect.map((report) => turnOutput(report, themes.stdout, themes.stderr)));
    },
  },
  link: {
    flags: { values: ["agent"] },
    help: "link",
    run: (parsed, _io, exec) => {
      const [target] = exactly(parsed, 1, "link <teammate|task-id> --agent <id>");
      const agent = parsed.values.get("agent");
      if (agent === undefined) throw new UsageError("--agent <id> is required");
      if ((target as string).startsWith("@")) {
        throw new UsageError("link a session to an individual teammate");
      }
      if (/^[0-9]+$/.test(target as string)) {
        return exec(Friends.link(positiveId(target, "<task-id>"), agent)).pipe(
          Effect.map(({ task, session }) => ({
            data: { task, session },
            text: `Task #${task.id} is linked to session ${session.agentId} on ${session.host} (${task.status}).\nRun '${NAME} resume ${task.id}' to wait for it or follow up.\n`,
          })),
        );
      }
      return exec(Friends.attach(target as string, agent)).pipe(
        Effect.map(({ task, session, delivery }) => ({
          data: { task, session, delivery },
          text:
            delivery === "already-sent"
              ? `Session ${agent} is already tracked as task #${task.id}.\n`
              : `Task #${task.id} now tracks session ${agent} for ${task.friend} (${session?.model ?? "unknown model"}, host ${task.host}). Nothing was sent.\nRun '${NAME} resume ${task.id}' without a prompt to collect its current reply.\nAfter collection, run '${NAME} resume ${task.id} "<prompt>"' to follow up.\n`,
        })),
      );
    },
  },
};
