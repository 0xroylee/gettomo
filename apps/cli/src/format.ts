import {
  runtimeLabel,
  type AssignmentReport,
  type Decision,
  type DeliveryReceipt,
  type FriendEntry,
  type GroupEntry,
  type ProviderInfo,
  type SessionLink,
  type SessionSummary,
  type RoutePlan,
  type RunEntry,
  type RunView,
  type Task,
  type TaskEntry,
  type Workspace,
  type TurnReport,
} from "@gettomo/core";

export const table = (
  headers: ReadonlyArray<string>,
  rows: ReadonlyArray<ReadonlyArray<string>>,
): string => {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (cells: ReadonlyArray<string>) =>
    cells
      .map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i] ?? 0)))
      .join("  ")
      .trimEnd();
  return [line(headers), ...rows.map(line)].join("\n") + "\n";
};

const oneLine = (text: string, max = 60): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

const indent = (text: string, prefix = "    "): string =>
  text
    .split("\n")
    .map((line) => (line === "" ? "" : prefix + line))
    .join("\n");

export const formatModels = (providers: ReadonlyArray<ProviderInfo>, all: boolean): string => {
  const rows: Array<Array<string>> = [];
  for (const provider of providers) {
    const ready = provider.enabled && provider.status === "ready";
    if (!ready && !all) continue;
    if (provider.models.length === 0) {
      rows.push([`${provider.id}/-`, provider.enabled ? provider.status : "disabled", ""]);
    }
    for (const model of provider.models) {
      rows.push([
        `${provider.id}/${model.id}${model.isDefault ? " *" : ""}`,
        provider.enabled ? provider.status : "disabled",
        model.label === model.id ? "" : model.label,
      ]);
    }
  }
  return rows.length === 0 ? "No models available.\n" : table(["MODEL", "STATUS", "LABEL"], rows);
};

export const formatFriends = (entries: ReadonlyArray<FriendEntry>): string =>
  entries.length === 0
    ? "No friends yet. Create one with 'gettomo create'.\n"
    : table(
        ["NAME", "PRESET", "MODEL", "STATUS", "DESCRIPTION"],
        entries.map((e) =>
          e._tag === "Readable"
            ? [
                e.friend.name,
                e.friend.preset,
                e.friend.model,
                "ok",
                oneLine(e.friend.description, 50),
              ]
            : [e.name, "-", "-", "UNREADABLE", oneLine(e.problem, 70)],
        ),
      );

export const formatGroups = (entries: ReadonlyArray<GroupEntry>): string =>
  entries.length === 0
    ? "No groups yet. Create one with 'gettomo group create'.\n"
    : table(
        ["NAME", "LEAD", "MEMBERS", "STATUS"],
        entries.map((e) =>
          e._tag === "Readable"
            ? [`@${e.group.name}`, e.group.lead, e.group.members.join(","), "ok"]
            : [`@${e.name}`, "-", "-", `UNREADABLE: ${oneLine(e.problem, 60)}`],
        ),
      );

export const formatTasks = (entries: ReadonlyArray<TaskEntry>): string =>
  entries.length === 0
    ? "No tasks yet.\n"
    : table(
        ["ID", "KIND", "TARGET", "FRIEND", "STATUS", "PARENT", "PROMPT"],
        entries.map((e) =>
          e._tag === "Task"
            ? [
                `#${e.task.id}`,
                e.task.kind,
                e.task.target,
                e.task.friend,
                e.task.status,
                e.task.parentId === null ? "-" : `#${e.task.parentId}`,
                e.task.kind === "attached" ? "(attached session)" : oneLine(e.task.prompt, 50),
              ]
            : [`#${e.id}`, "-", "-", "-", "UNREADABLE", "-", oneLine(e.problem, 50)],
        ),
      );

export const formatSessions = (sessions: ReadonlyArray<SessionLink>): string =>
  sessions.length === 0
    ? "No sessions yet.\n"
    : table(
        ["AGENT", "FRIEND", "MODEL", "TASK", "ORIGIN", "HOST"],
        sessions.map((s) => [
          s.agentId,
          s.friend,
          s.model,
          s.taskId === null ? "-" : `#${s.taskId}`,
          s.origin,
          s.host,
        ]),
      );

const statusLine = (task: Task): string => {
  const who =
    task.kind === "group" || (task.target.startsWith("@") && task.kind === "followup")
      ? `${task.friend} (${task.target} lead)`
      : task.friend;
  return `Task #${task.id} → ${who}: ${task.status}`;
};

const taskBody = (task: Task): Array<string> => {
  if (task.status === "completed" && task.result !== null) return [indent(task.result.trim())];
  if (task.status === "running") {
    return [`    No reply yet. Run 'gettomo resume ${task.id}' to wait again.`];
  }
  if (task.error !== null) return [indent(task.error)];
  return [];
};

const assignmentLines = (report: AssignmentReport): Array<string> => {
  if (report.outcome === "rejected" || report.child === null) {
    return [`  ${report.outcome} ${report.member}: ${report.reason ?? "no reason"}`];
  }
  const { task } = report.child;
  return [
    `  ${statusLine(task)}${report.child.delivery === "already-sent" ? " (already delivered)" : ""}`,
    `    Assignment: ${oneLine(report.instructions, 100)}`,
    ...taskBody(task).map((line) => indent(line, "  ")),
  ];
};

const workspaceLines = (w: Workspace, task: number) => [
  `  Edits:    ${w.path} (from ${w.base.slice(0, 12)} in ${w.source})`,
  `  Review:   git -C ${shellQuote(w.path)} status && git -C ${shellQuote(w.path)} diff`,
  `  Continue: gettomo resume ${task} "<prompt>" --edit`,
];
const shellQuote = (value: string) =>
  /^[\w@%+=:,./-]+$/u.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";

export const formatTurn = (report: TurnReport): string => {
  if (report.synthesisRequested) {
    const final = report.synthesis?.task;
    return (
      [
        statusLine(report.task),
        ...report.assignments.flatMap((a) =>
          a.child ? ["  " + statusLine(a.child.task)] : assignmentLines(a),
        ),
        "",
        ...(final
          ? [
              `Final report from ${final.friend} (#${final.id}, ${final.status})`,
              ...taskBody(final),
            ]
          : [
              `No final report yet. Check the assignments and run 'gettomo resume ${report.task.id}' to continue.`,
            ]),
      ].join("\n") + "\n"
    );
  }
  const lines = [
    `${statusLine(report.task)}${report.delivery === "already-sent" ? " (already delivered)" : ""}`,
    ...(report.task.kind === "followup" && report.task.requestScope.startsWith("ask:")
      ? [`  Reused the session from task #${report.task.parentId}.`]
      : []),
    ...(report.workspace ? workspaceLines(report.workspace, report.task.id) : []),
    ...taskBody(report.task),
  ];
  if (report.assignmentProblem !== null) {
    lines.push("", `Assignments ignored: ${report.assignmentProblem}`);
  }
  if (report.assignments.length > 0) {
    lines.push("", `Assignments from ${report.task.friend}:`);
    for (const a of report.assignments) lines.push(...assignmentLines(a));
  }
  return lines.join("\n") + "\n";
};

export const formatTaskDetail = (detail: {
  readonly task: Task;
  readonly receipt: DeliveryReceipt | null;
  readonly decisions: ReadonlyArray<Decision>;
  readonly children: ReadonlyArray<Task>;
}): string => {
  const { task, receipt } = detail;
  const lines = [
    statusLine(task),
    `  Kind:     ${task.kind}${task.parentId === null ? "" : ` (from #${task.parentId})`}`,
    `  Target:   ${task.target}`,
    `  Session:  ${task.agentId} on ${task.host}`,
    `  Request:  ${task.requestScope} ${task.requestId}`,
    `  Delivery: ${receipt === null ? "no receipt" : `${receipt.status} (attempts ${receipt.attempts})${receipt.detail ? `: ${receipt.detail}` : ""}`}`,
    `  Created:  ${task.createdAt}`,
  ];
  if (task.kind !== "attached") lines.push("", "Prompt:", indent(task.prompt));
  if (task.result !== null) lines.push("", "Reply:", indent(task.result.trim()));
  if (task.error !== null) lines.push("", "Problem:", indent(task.error));
  if (detail.decisions.length > 0) {
    lines.push("", "Decisions:");
    for (const d of detail.decisions) {
      lines.push(
        d.outcome === "assigned"
          ? `  ${d.ordinal}. assigned ${d.member} → #${d.childTaskId ?? "?"}: ${oneLine(d.instructions, 80)}`
          : `  ${d.ordinal}. rejected ${d.member}: ${d.reason ?? ""}`,
      );
    }
  }
  if (detail.children.length > 0) {
    lines.push("", "Subtasks:");
    for (const child of detail.children) {
      lines.push(`  #${child.id} ${child.kind} ${child.friend}: ${child.status}`);
    }
  }
  return lines.join("\n") + "\n";
};

export const formatDirectory = (
  sessions: ReadonlyArray<SessionSummary>,
  inbox: boolean,
  runtimeName = "paseo",
): string => {
  if (!sessions.length)
    return inbox
      ? "Nothing needs attention.\n"
      : `No matching ${runtimeLabel(runtimeName)} sessions.\n`;
  const attention = sessions.filter((s) => s.action).length;
  const running = sessions.filter((s) => s.status === "running").length;
  const directories = new Set(sessions.map((s) => s.cwd)).size;
  const heading = [
    sessions.length + (sessions.length === 1 ? " session" : " sessions"),
    directories + (directories === 1 ? " directory" : " directories"),
    running + " running",
    attention + (attention === 1 ? " needs attention" : " need attention"),
  ].join(" · ");
  return (
    heading +
    "\n" +
    table(
      ["STATUS", "FRIEND", "TASK", "DIRECTORY", "SESSION", "SUMMARY / NEXT ACTION"],
      sessions.map((s) => [
        s.status,
        s.friend ?? "—",
        s.taskId ? `#${s.taskId}` : "—",
        oneLine(s.cwd.split(/[\\/]/u).at(-1) ?? s.cwd, 28),
        s.agentId,
        oneLine(s.summary, 72) + (s.action ? ` · ${s.action}` : ""),
      ]),
    ) +
    sessions
      .filter((s) => s.workspace)
      .map((s) => `Edits for ${s.agentId}: ${s.workspace?.path}\n`)
      .join("")
  );
};
export const formatRoute = (plan: RoutePlan): string =>
  [
    `${plan.decision.toUpperCase()} · ${plan.reason}`,
    ...plan.candidates.map(
      ({ session: s, matched }) =>
        `  #${s.taskId} ${s.friend} [${s.status}] ${oneLine(s.summary)} (${matched.join(", ")})`,
    ),
    plan.decision === "reuse"
      ? "Preview only. Use --send to route, or gettomo resume " +
        plan.match?.taskId +
        " <prompt> to select this task."
      : "Nothing sent.",
    "",
  ].join("\n");

const stamp = (time: unknown) =>
  typeof time === "number"
    ? new Date(time)
        .toISOString()
        .replace("T", " ")
        .replace(/\.\d{3}Z$/u, " UTC")
    : "—";
type Fields = Record<string, unknown>;
const totals = (row: Fields) =>
  `${row["monitored"]} monitored · ${row["active"]} running · ${row["stalled"]} stalled · ${row["attention"]} need attention · ${row["pending"]} pending jobs`;

export function formatCoordinator(data: unknown): string {
  if (Array.isArray(data)) {
    const rows = data as Fields[];
    if (!rows.length) return "No entries.\n";
    if (rows[0] && "kind" in rows[0])
      return table(
        ["TIME", "EVENT", "FRIEND", "TASK", "DETAIL"],
        rows.map((row) => [
          stamp(row["at"]),
          String(row["kind"]),
          String(row["friend"] ?? "—"),
          row["task"] ? "#" + String(row["task"]) : "—",
          String(row["message"]),
        ]),
      );
    return table(
      ["JOB", "FRIEND", "STATE", "DUE", "TASK", "DETAIL"],
      rows.map((row) => [
        "#" + String(row["id"]),
        String(row["target"]),
        String(row["state"]),
        ["queued", "waiting"].includes(String(row["state"])) ? stamp(row["due"]) : "—",
        row["lastTask"] ? "#" + String(row["lastTask"]) : "—",
        String(
          row["note"] ??
            (row["source"]
              ? "Follow #" + String(row["source"])
              : "Every " + String(Number(row["period"]) / 60000) + " min"),
        ),
      ]),
    );
  }
  const row = data as Fields;
  if ("running" in row || "days" in row) {
    const lines: string[] = [];
    if ("running" in row) {
      lines.push(
        row["running"]
          ? "GetTomo daemon running (PID " + String(row["pid"]) + ")"
          : "GetTomo daemon stopped",
      );
      lines.push("Watching " + (row["group"] ? "@" + String(row["group"]) : "all linked Friends"));
    }
    lines.push(totals(row), "Last scan: " + stamp(row["lastScan"]));
    if (row["problem"]) lines.push(String(row["problem"]));
    if (Array.isArray(row["days"]))
      for (const day of row["days"] as Fields[]) lines.push(String(day["summary"]));
    return lines.join("\n") + "\n";
  }
  if ("group" in row)
    return (
      "Watch set to " + (row["group"] ? "@" + String(row["group"]) : "all linked Friends") + ".\n"
    );
  if (row["state"] === "cancelled") return "Cancelled job #" + String(row["id"]) + ".\n";
  return `Queued job #${row["id"]} for ${row["target"]} at ${stamp(row["due"])}. Run 'gettomo daemon status' to check the worker.\n`;
}

export const formatRuns = (entries: ReadonlyArray<RunEntry>): string =>
  entries.length === 0
    ? "No runs. Queue one with 'gettomo run add @group \"<prompt>\"'.\n"
    : table(
        ["RUN", "STATE", "GROUP", "LIMIT", "LEAD", "PROMPT"],
        entries.map((e) =>
          e._tag === "Run"
            ? [
                `#${e.run.id}`,
                e.run.state,
                `@${e.run.group}`,
                String(e.run.limit),
                e.run.leadTask === null ? "-" : `#${e.run.leadTask}`,
                oneLine(e.run.prompt, 50),
              ]
            : [`#${e.id}`, "unreadable", "-", "-", "-", oneLine(e.problem, 50)],
        ),
      );

export const formatRun = (view: RunView): string => {
  const { run, plan } = view;
  const lines = [
    `Run #${run.id} @${run.group}: ${run.state} (limit ${run.limit})`,
    `  Lead:    ${run.leadTask === null ? "not sent yet" : `task #${run.leadTask} (${plan?.lead.status ?? "unknown"})`}`,
    `  Project: ${run.cwd}`,
  ];
  if (run.note && run.note !== "closed") lines.push(`  Note:    ${oneLine(run.note, 200)}`);
  if (plan?.problem) lines.push(`  Plan problem: ${plan.problem}`);
  if (plan?.slots.length) {
    lines.push("", "Plan:");
    lines.push(
      indent(
        table(
          ["#", "MEMBER", "STATE", "TASK", "AFTER", "INSTRUCTIONS"],
          plan.slots.map((s) => [
            String(s.ordinal),
            s.member + (s.capability ? ` (${s.capability})` : ""),
            s.state,
            s.taskId === null
              ? "-"
              : `#${s.taskId}` + (s.attempts.length > 1 ? ` (retry of #${s.attempts.at(-2)})` : ""),
            s.dependsOn.join(",") || "-",
            oneLine(s.instructions, 50),
          ]),
        ).trimEnd(),
        "  ",
      ),
    );
  }
  if (plan?.synthesis)
    lines.push("", `Final report: task #${plan.synthesis.id} (${plan.synthesis.status})`);
  else if (plan?.synthesisRequested)
    lines.push("", "Final report: after every assignment succeeds");
  return lines.join("\n") + "\n";
};
