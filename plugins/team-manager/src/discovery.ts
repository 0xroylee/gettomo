import { runtime, status, runStatus, type TomoRuntimeName } from "@gettomo/sdk";
import { existsSync } from "node:fs";
import { localOrca, orcaTasks, orcaStatus, prepareOrca } from "./orca.ts";
import { paseo } from "./paseo.ts";
import {
  activeRuntime,
  dayMs,
  field,
  json,
  key,
  phase,
  rows,
  type Inventory,
  type Setup,
  type Work,
} from "./work.ts";

const states: Record<string, Work["phase"]> = {
  working: phase.running,
  running: phase.running,
  active: phase.running,
  queued: phase.queued,
  waiting: phase.unknown,
  permission: phase.blocked,
  blocked: phase.unknown,
  "needs-attention": phase.unknown,
  done: phase.finished,
  completed: phase.finished,
  idle: phase.finished,
  closed: phase.unknown,
  error: phase.failed,
  failed: phase.failed,
};
const terminal = [runtime.orca, runtime.herdr, runtime.rex] as const;
type Terminal = (typeof terminal)[number];
const bins: Record<Terminal, string> = {
  orca: "/Applications/Orca.app/Contents/Resources/bin/orca",
  herdr: "herdr",
  rex: "/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex",
};
const orcaIdFields: Record<string, readonly string[]> = {
  agent: ["orca_session_id", "orcaSessionId", "agent_id", "sessionId"],
  terminal: ["handle", "terminal_id"],
  run: ["run_id", "runId"],
  orchestration: ["task_id", "taskId"],
  automations: ["automation_id", "automationId"],
};
const commands: Record<Terminal, string[][]> = {
  orca: [
    ["agent", "list"],
    ["automations", "list"],
    ["automations", "runs"],
    ["terminal", "list"],
  ],
  herdr: [["session", "list"]],
  rex: [["ls"]],
};
async function native(
  s: Setup,
  source: Terminal,
  out: Inventory,
  details: boolean,
  morning: boolean,
) {
  const bundled = bins[source];
  const bin =
    process.env["GETTOMO_" + source.toUpperCase() + "_BIN"] ??
    (existsSync(bundled) ? bundled : source);
  if (source === runtime.orca && details) {
    const readiness = await prepareOrca(s, bin, morning);
    if (readiness !== orcaStatus.ready) {
      out.missing.push(source + " " + readiness);
      return;
    }
  }
  const options =
    source === runtime.rex
      ? ["--autostart=false", "--short=false", "--json"]
      : source === runtime.orca
        ? localOrca
        : [];
  async function collect(args: string[], session?: string, run?: string) {
    const type = args[0] === "ls" ? "session" : args[1] === "runs" ? "run" : args[0]!;
    const cmd =
      source === runtime.herdr && type === "session" ? [...args, "--json"] : [...args, ...options];
    try {
      const data = await json(bin, session ? ["--session", session, ...cmd] : cmd, s.cwd);
      if (source === runtime.orca) {
        const result = (
          data as { result?: { truncated?: boolean; hostScope?: { omittedHostIds?: unknown[] } } }
        ).result;
        if (result?.truncated) out.missing.push("orca " + type + " truncated");
        if (result?.hostScope?.omittedHostIds?.length) out.missing.push("orca remote hosts");
      }
      const items = rows(data, [type + "s", "agents", "tasks", "automations", "items", "panes"]);
      for (const row of items) {
        // Child rows can carry both their own ID and the parent run or schedule ID.
        const id =
          source === runtime.orca
            ? field(row, ...(orcaIdFields[type] ?? []), "id", "name", "label")
            : field(row, type + "_id", "sessionId", "agent_id", "pane_id", "id", "name", "label");
        if (!id) {
          out.missing.push(source + " " + type);
          continue;
        }
        if (source === runtime.rex && type === "session") {
          await collect(["window", "ls", "-s", id]);
          await collect(["block", "ls", "-s", id]);
        }
        if (
          source === runtime.herdr &&
          type === "session" &&
          row["running"] === true &&
          /^[a-zA-Z0-9_.-]+$/.test(id)
        ) {
          await collect(["agent", "list"], id);
          if (details) await collect(["workspace", "list"], id);
        }
        const title =
          field(
            row,
            "title",
            "name",
            "label",
            "summary",
            "description",
            "command_name",
            "automationName",
          ) || type;
        const raw = field(row, "state", "status").toLowerCase();
        const state =
          type === "agent" &&
          ["blocked", "waiting", "needs-attention"].includes(raw) &&
          ((source === runtime.orca && (raw === "waiting" || raw === "blocked")) ||
            row["requiresApproval"] === true ||
            row["needs_input"] === true ||
            ["permission", "question", "approval"].includes(
              field(row, "attentionReason", "reason"),
            ))
            ? phase.blocked
            : (states[raw] ?? phase.unknown);
        const item: Work = {
          id: [run ?? session, type, id].join("/"),
          source,
          host: "",
          cwd: field(row, "cwd", "worktreePath", "worktree_path", "path"),
          title,
          reply:
            source === runtime.orca && (type === "run" || type === "orchestration")
              ? field(row, "result", "summary").slice(-1800)
              : "",
          phase: state,
          request: field(row, "permissionId", "request_id", "requestId"),
          updated: field(
            row,
            "updatedAt",
            "updated_at",
            "timestamp",
            "last_activity_at",
            "lastActivityAt",
            "lastOutputAt",
            "finishedAt",
            "completedAt",
          ),
        };
        out.items.push(item);
        if (
          details &&
          source === runtime.orca &&
          type === "agent" &&
          state === phase.finished &&
          id.startsWith("orca_session_id:")
        ) {
          try {
            const entries = rows(
              await json(bin, ["agent", "read", id, "--limit", "1", ...options], s.cwd),
              ["entries", "messages"],
            );
            const last = entries.at(-1);
            if (last && field(last, "role", "type").startsWith("assistant"))
              item.reply = field(last, "text", "content").slice(-1800);
            if (!item.reply) out.missing.push("orca agent replies");
          } catch {
            out.missing.push("orca agent replies");
          }
        }
      }
    } catch {
      out.missing.push(source + " " + type);
    }
  }
  await Promise.all([
    ...(source === runtime.orca && details
      ? [
          orcaTasks(s, bin, (args, run) => collect(args, undefined, run)).catch(() =>
            out.missing.push("orca orchestration"),
          ),
        ]
      : []),
    ...commands[source]
      .filter(
        (args) => details || source === runtime.rex || args[0] === "agent" || args[0] === "session",
      )
      .map((args) => collect(args)),
  ]);
}
function cli(s: Setup, source: TomoRuntimeName, ...args: string[]) {
  return json(
    process.execPath,
    ["--no-env-file", s.entry, ...args, "--runtime", source, "--home", s.home, "--json"],
    s.cwd,
  ).then((data) => rows(data));
}
const leadKey = (host: unknown, id: unknown) => JSON.stringify([host, id]);
const agentKey = (row: Record<string, unknown>) => JSON.stringify([row["host"], row["agentId"]]);
export async function discover(
  s: Setup,
  now: number,
  details = true,
  retained = new Set<string>(),
  morning = false,
): Promise<Inventory> {
  const out: Inventory = { items: [], missing: [] };
  const selected = activeRuntime(s);
  const scripted = selected === runtime.scripted;
  const tasks = new Map<string, Record<string, unknown>>();
  const own = new Set<string>();
  const delegates = new Map<string, string[]>();
  const plans = new Map<string, { summary: string; complete: boolean; failed: boolean }>();

  async function managed(source: TomoRuntimeName) {
    const sessions = await cli(s, source, "sessions", "--all");
    for (const row of sessions) {
      const updated = field(row, "updatedAt");
      const state = field(row, "status");
      out.items.push({
        source,
        host: field(row, "host"),
        id: field(row, "agentId"),
        title: field(row, "title") || "Untitled",
        cwd: field(row, "cwd"),
        updated,
        request: field(row, "permissionId", "requestId"),
        ...(Array.isArray(row["requestIds"])
          ? { requestIds: row["requestIds"].filter((id): id is string => typeof id === "string") }
          : {}),
        phase:
          state === "closed" && row["attention"]
            ? phase.finished
            : (states[state] ?? phase.unknown),
        reply: "",
      });
    }
  }
  const guard = async (label: string, p: Promise<unknown>) => {
    try {
      await p;
    } catch {
      out.missing.push(label);
    }
  };
  const inventory = async () => {
    for (const row of await cli(s, selected, "tasks")) {
      const t = row["task"] as Record<string, unknown> | undefined;
      if (!t) {
        out.missing.push("task records");
        continue;
      }
      const id = agentKey(t);
      if (t["kind"] === "delegated") {
        const parent = leadKey(t["host"], t["parentId"]);
        delegates.set(parent, [
          ...(delegates.get(parent) ?? []),
          field(t, "friend") + " " + field(t, "status"),
        ]);
      }
      if (
        field(t, "prompt").startsWith("Team Manager assessment") ||
        field(t, "prompt").startsWith("Team Manager priority review") ||
        field(t, "prompt").startsWith("Team Manager discussion")
      )
        own.add(id);
      if (!tasks.has(id) || field(tasks.get(id)!, "updatedAt") < field(t, "updatedAt"))
        tasks.set(id, t);
    }
  };
  await Promise.all([
    guard("GetTomo", inventory()),
    ...(scripted
      ? [guard(selected, managed(selected))]
      : [
          guard("Paseo", paseo(out, s.paseoUrl, now, details, retained)),
          ...terminal.map((source) => guard(source + " managed", managed(source))),
          ...terminal.map((source) => guard(source, native(s, source, out, details, morning))),
        ]),
  ]);
  if (details) {
    const seen = new Set(out.items.map((w) => JSON.stringify([w.host, w.id])));
    for (const [id, t] of tasks) {
      if (
        seen.has(id) ||
        own.has(id) ||
        !Object.values(status).some((value) => value === t["status"])
      )
        continue;
      const host = field(t, "host");
      const updated = field(t, "updatedAt");
      if (now - Date.parse(updated) > dayMs) continue;
      const source =
        terminal.find((value) => host.startsWith(value + ":")) ??
        (scripted ? runtime.scripted : runtime.paseo);
      out.items.push({
        source,
        host,
        id: field(t, "agentId"),
        title: field(t, "target", "friend") + " #" + field(t, "id"),
        reply: field(t, "result").slice(-1800),
        updated,
        cwd: "",
        phase:
          t["status"] === status.completed
            ? phase.finished
            : t["status"] === status.failed
              ? phase.failed
              : phase.unknown,
      });
      out.missing.push(source + " live status");
    }
    await guard(
      "GetTomo runs",
      cli(s, selected, "run", "list").then(async (records) => {
        for (const row of records) {
          const run = row["run"] as Record<string, unknown> | undefined;
          if (!run) {
            out.missing.push("run records");
            continue;
          }
          const source = Object.values(runtime).find((r) => r === run["runtime"]);
          if (!source) continue;
          const host = field(run, "host");
          if (!run["leadTask"]) {
            if (run["state"] === runStatus.queued)
              out.items.push({
                source,
                id: "run/" + field(run, "id"),
                host,
                title: "Queued " + field(run, "group"),
                updated: field(run, "createdAt"),
                phase: phase.queued,
                cwd: field(run, "cwd"),
                reply: "",
              });
            continue;
          }
          const lead = leadKey(host, run["leadTask"]);
          const complete = run["state"] === runStatus.completed;
          const summary = "Run #" + field(run, "id") + " " + field(run, "state");
          const failed = [
            runStatus.blocked,
            runStatus.failed,
            runStatus.cancelled,
            runStatus.uncertain,
          ].some((state) => state === run["state"]);
          plans.set(lead, { summary, complete, failed });
          if (complete || !delegates.has(lead)) continue;
          await guard(
            "run dependencies",
            (async () => {
              const view = (await json(
                process.execPath,
                [
                  "--no-env-file",
                  s.entry,
                  "run",
                  "show",
                  field(run, "id"),
                  "--home",
                  s.home,
                  "--runtime",
                  source,
                  "--json",
                ],
                s.cwd,
              )) as { plan?: { slots: { member: string; dependsOn: string[]; state: string }[] } };
              const edges = view.plan?.slots.map(
                (slot) =>
                  slot.member +
                  " " +
                  slot.state +
                  (slot.dependsOn.length ? " after " + slot.dependsOn.join(",") : ""),
              );
              if (edges?.length)
                plans.set(lead, { summary: summary + " · " + edges.join(", "), complete, failed });
            })(),
          );
        }
      }),
    );
  }
  const unique = new Map<string, Work>();
  for (const w of out.items) {
    const id = JSON.stringify([w.host, w.id]);
    if (own.has(id)) continue;
    const t = tasks.get(id);
    if (w.requestIds?.length) {
      w.requestIds = [...new Set(w.requestIds)].toSorted();
      w.request = w.requestIds.join(",");
      if (typeof t?.["id"] === "number") w.task = t["id"];
    }
    if (t && w.phase === phase.finished && t["status"] === status.completed && !w.reply) {
      w.reply = field(t, "result").slice(-1800);
      w.updated = field(t, "updatedAt");
    }
    if (t) {
      const delegated = t["kind"] === "delegated";
      const lead = leadKey(
        w.host,
        delegated || t["kind"] === "synthesis" ? t["parentId"] : t["id"],
      );
      const members = delegates.get(lead);
      const plan = plans.get(lead);
      if (delegated && w.phase !== phase.blocked && w.phase !== phase.failed) continue;
      if (plan || members) w.group = plan?.summary ?? "Team · " + members!.join(", ");
      if (
        !delegated &&
        w.phase === phase.finished &&
        ((plan && !plan.complete) ||
          (!plan &&
            t["kind"] !== "synthesis" &&
            (members || w.reply.includes("friends-assignments"))))
      ) {
        w.phase = plan?.failed ? phase.failed : phase.running;
      }
      if (t["status"] === status.uncertain || t["status"] === status.dispatching)
        w.phase = phase.failed;
    }
    if (w.phase === phase.unknown || w.phase === phase.finished || w.phase === phase.failed) {
      const age = now - Date.parse(w.updated);
      if ((age > dayMs && !retained.has(key(w))) || age < 0) continue;
    }
    unique.set(key(w), w);
  }
  return {
    missing: [...new Set(out.missing)].toSorted(),
    items: [...unique.values()].toSorted(
      (a, b) => b.updated.localeCompare(a.updated) || a.id.localeCompare(b.id),
    ),
  };
}
