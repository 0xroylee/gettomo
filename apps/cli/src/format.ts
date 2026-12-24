import {
  type AssignmentReport,
  type Decision,
  type DeliveryReceipt,
  type FriendEntry,
  type GroupEntry,
  type ProviderInfo,
  type RoutePlan,
  type RunEntry,
  type RunView,
  runtimeLabel,
  type SessionLink,
  type SessionSummary,
  type Task,
  type TaskEntry,
  type TurnReport,
  type Workspace,
} from "@gettomo/core";
import {
  inline,
  plainTheme,
  sanitizeTerminalText,
  statusTone,
  type Theme,
  type Tone,
} from "./theme.ts";

const styleTableCell = (header: string, raw: string, theme: Theme): string => {
  switch (header) {
    case "STATUS":
    case "STATE":
    case "EVENT": {
      const tone = statusTone(raw);
      return tone ? theme.paint(tone, raw) : raw;
    }
    case "TARGET":
    case "GROUP":
    case "NAME":
      if (raw === "-" || raw === "—") return theme.paint("dim", raw);
      return raw.startsWith("@") ? theme.paint("iris", raw) : theme.paint("bold", raw);
    case "FRIEND":
    case "LEAD":
    case "MEMBER":
      return raw === "-" || raw === "—" ? theme.paint("dim", raw) : theme.paint("bold", raw);
    case "ID":
    case "TASK":
    case "RUN":
    case "JOB":
    case "#":
      return raw.startsWith("#") ? theme.paint("bold", raw) : theme.paint("dim", raw);
    case "PARENT":
    case "TIME":
    case "DUE":
    case "HOST":
    case "SESSION":
    case "AGENT":
    case "KIND":
    case "ORIGIN":
      return theme.paint("dim", raw);
    case "MODEL":
      if (raw === "-" || raw === "—") return theme.paint("dim", raw);
      return raw.endsWith(" *") ? raw.slice(0, -2) + theme.paint("signal", " *") : raw;
    default:
      return raw;
  }
};

export const table = (
  headers: ReadonlyArray<string>,
  rows: ReadonlyArray<ReadonlyArray<string>>,
  theme: Theme = plainTheme,
): string => {
  if (!theme.rich) {
    const widths = headers.map((h, i) =>
      Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)),
    );
    const line = (cells: ReadonlyArray<string>) =>
      cells
        .map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i] ?? 0)))
        .join("  ")
        .trimEnd();
    return [line(headers), ...rows.map(line)].join("\n") + "\n";
  }

  const cleanHeaders = headers.map((h) => inline(h));
  const styledHeaders = cleanHeaders.map((h) => theme.paint("dim", h));
  const styledRows = rows.map((row) =>
    cleanHeaders.map((header, i) => styleTableCell(header, inline(row[i] ?? ""), theme)),
  );
  const widths = styledHeaders.map((h, i) =>
    Math.max(Bun.stringWidth(h), ...styledRows.map((r) => Bun.stringWidth(r[i] ?? ""))),
  );
  const line = (cells: ReadonlyArray<string>) => {
    let lastNonEmpty = cells.length - 1;
    while (lastNonEmpty > 0 && Bun.stringWidth(cells[lastNonEmpty] ?? "") === 0) {
      lastNonEmpty--;
    }
    return cells
      .slice(0, lastNonEmpty + 1)
      .map((cell, i) => {
        if (i === lastNonEmpty) return cell;
        const pad = Math.max(0, (widths[i] ?? 0) - Bun.stringWidth(cell));
        return cell + " ".repeat(pad);
      })
      .join("  ")
      .replace(/ +$/u, "");
  };
  return [line(styledHeaders), ...styledRows.map(line)].join("\n") + "\n";
};

const oneLine = (text: string, max = 60): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

const cleanLine = (text: string, max: number, theme: Theme): string =>
  oneLine(theme.rich ? inline(text) : text, max);

const indent = (text: string, prefix = "    "): string =>
  text
    .split("\n")
    .map((line) => (line === "" ? "" : prefix + line))
    .join("\n");

export const formatModels = (
  providers: ReadonlyArray<ProviderInfo>,
  all: boolean,
  theme: Theme = plainTheme,
): string => {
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
  return rows.length === 0
    ? "No models available.\n"
    : table(["MODEL", "STATUS", "LABEL"], rows, theme);
};

export const formatFriends = (
  entries: ReadonlyArray<FriendEntry>,
  theme: Theme = plainTheme,
): string =>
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
                cleanLine(e.friend.description, 50, theme),
              ]
            : [e.name, "-", "-", "UNREADABLE", cleanLine(e.problem, 70, theme)],
        ),
        theme,
      );

export const formatGroups = (
  entries: ReadonlyArray<GroupEntry>,
  theme: Theme = plainTheme,
): string =>
  entries.length === 0
    ? "No groups yet. Create one with 'gettomo group create'.\n"
    : table(
        ["NAME", "LEAD", "MEMBERS", "STATUS"],
        entries.map((e) =>
          e._tag === "Readable"
            ? [`@${e.group.name}`, e.group.lead, e.group.members.join(","), "ok"]
            : [`@${e.name}`, "-", "-", `UNREADABLE: ${cleanLine(e.problem, 60, theme)}`],
        ),
        theme,
      );

export const formatTasks = (
  entries: ReadonlyArray<TaskEntry>,
  theme: Theme = plainTheme,
): string =>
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
                e.task.kind === "attached"
                  ? "(attached session)"
                  : cleanLine(e.task.prompt, 50, theme),
              ]
            : [`#${e.id}`, "-", "-", "-", "UNREADABLE", "-", cleanLine(e.problem, 50, theme)],
        ),
        theme,
      );

export const formatSessions = (
  sessions: ReadonlyArray<SessionLink>,
  theme: Theme = plainTheme,
): string =>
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
        theme,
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

const dot = (status: string, theme: Theme): string => {
  const tone = statusTone(status);
  return tone ? theme.paint(tone, "⏺") : "⏺";
};

const paintStatus = (status: string, theme: Theme): string => {
  const tone = statusTone(status);
  return tone ? theme.paint(tone, status) : status;
};

const paintLines = (tone: Tone, text: string, theme: Theme): string =>
  text
    .split("\n")
    .map((line) => (line === "" ? "" : theme.paint(tone, line)))
    .join("\n");

const sep = (theme: Theme): string => ` ${theme.paint("dim", "·")} `;

const subRow = (text: string, theme: Theme): string =>
  text
    .split("\n")
    .map((line, idx) =>
      idx === 0 ? `  ${theme.paint("dim", "⎿")}  ${line}` : line === "" ? "" : `     ${line}`,
    )
    .join("\n");

const richTaskHeader = (task: Task, theme: Theme, suffix = ""): string => {
  const isGroupLead =
    task.kind === "group" || (task.target.startsWith("@") && task.kind === "followup");
  const who = isGroupLead
    ? `${theme.paint("bold", inline(task.friend))} ${theme.paint("iris", inline(task.target))} ${theme.paint("dim", "lead")}`
    : theme.paint("bold", inline(task.friend));
  return `${dot(task.status, theme)} ${who} ${theme.paint("dim", `#${task.id}`)}${sep(theme)}${paintStatus(task.status, theme)}${suffix}`;
};

const richTaskOutcome = (task: Task, theme: Theme, replyIndent = "  "): Array<string> => {
  if (task.status === "completed" && task.result !== null) {
    const clean = sanitizeTerminalText(task.result).trim();
    return clean ? [indent(clean, replyIndent)] : [];
  }
  if (task.status === "running") {
    const hint = theme.paint("dim", `No reply yet. Run 'gettomo resume ${task.id}' to wait again.`);
    return [replyIndent === "  " ? subRow(hint, theme) : `${replyIndent}${hint}`];
  }
  if (task.error !== null) {
    const clean = sanitizeTerminalText(task.error).trim();
    if (!clean) return [];
    const err = paintLines("forge", clean, theme);
    return [replyIndent === "  " ? subRow(err, theme) : indent(err, replyIndent)];
  }
  return [];
};

const richAssignmentLines = (
  report: AssignmentReport,
  theme: Theme,
  includeChildBody: boolean,
): Array<string> => {
  if (report.outcome === "rejected" || report.child === null) {
    return [
      subRow(
        `${dot(report.outcome, theme)} ${theme.paint("bold", inline(report.member))}${sep(theme)}${paintStatus(report.outcome, theme)}${sep(theme)}${inline(report.reason ?? "no reason")}`,
        theme,
      ),
    ];
  }
  const { task } = report.child;
  const already =
    report.child.delivery === "already-sent" ? ` ${theme.paint("dim", "(already delivered)")}` : "";
  const header = subRow(
    `${dot(task.status, theme)} ${theme.paint("bold", inline(task.friend))} ${theme.paint("dim", `#${task.id}`)}${sep(theme)}${paintStatus(task.status, theme)}${already}${sep(theme)}${cleanLine(report.instructions, 100, theme)}`,
    theme,
  );
  return includeChildBody ? [header, ...richTaskOutcome(task, theme, "     ")] : [header];
};

const richWorkspaceRow = (w: Workspace, taskId: number, theme: Theme): string => {
  const safePath = inline(w.path);
  return subRow(
    [
      `${theme.paint("dim", "Edits:")}    ${safePath} ${theme.paint("dim", `(from ${inline(w.base.slice(0, 12))} in ${inline(w.source)})`)}`,
      `${theme.paint("dim", "Review:")}   git -C ${shellQuote(safePath)} status && git -C ${shellQuote(safePath)} diff`,
      `${theme.paint("dim", "Continue:")} gettomo resume ${taskId} "<prompt>" --edit`,
    ].join("\n"),
    theme,
  );
};

export const formatTurn = (report: TurnReport, theme: Theme = plainTheme): string => {
  if (!theme.rich) {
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
  }

  const already =
    report.delivery === "already-sent" ? ` ${theme.paint("dim", "(already delivered)")}` : "";
  if (report.synthesisRequested) {
    const final = report.synthesis?.task;
    return (
      [
        richTaskHeader(report.task, theme, already),
        ...report.assignments.flatMap((a) => richAssignmentLines(a, theme, false)),
        ...(final
          ? [
              "",
              `${dot(final.status, theme)} ${theme.paint("bold", inline(final.friend))} ${theme.paint("dim", `#${final.id}`)}${sep(theme)}${paintStatus(final.status, theme)}${sep(theme)}${theme.paint("dim", "final report")}`,
              ...richTaskOutcome(final, theme),
            ]
          : [
              subRow(
                theme.paint(
                  "dim",
                  `No final report yet. Check the assignments and run 'gettomo resume ${report.task.id}' to continue.`,
                ),
                theme,
              ),
            ]),
      ].join("\n") + "\n"
    );
  }

  const lines = [
    richTaskHeader(report.task, theme, already),
    ...(report.task.kind === "followup" && report.task.requestScope.startsWith("ask:")
      ? [
          subRow(
            theme.paint("dim", `Reused the session from task #${report.task.parentId}.`),
            theme,
          ),
        ]
      : []),
    ...(report.workspace ? [richWorkspaceRow(report.workspace, report.task.id, theme)] : []),
    ...richTaskOutcome(report.task, theme),
  ];
  if (report.assignmentProblem !== null) {
    lines.push(
      subRow(
        theme.paint("signal", `Assignments ignored: ${inline(report.assignmentProblem)}`),
        theme,
      ),
    );
  }
  for (const a of report.assignments) {
    lines.push(...richAssignmentLines(a, theme, true));
  }
  return lines.join("\n") + "\n";
};

export const formatTaskDetail = (
  detail: {
    readonly task: Task;
    readonly receipt: DeliveryReceipt | null;
    readonly decisions: ReadonlyArray<Decision>;
    readonly children: ReadonlyArray<Task>;
  },
  theme: Theme = plainTheme,
): string => {
  const { task, receipt } = detail;
  if (!theme.rich) {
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
  }

  const targetStyled = task.target.startsWith("@")
    ? theme.paint("iris", inline(task.target))
    : theme.paint("bold", inline(task.target));
  const deliveryStyled =
    receipt === null
      ? theme.paint("dim", "no receipt")
      : `${paintStatus(receipt.status, theme)} ${theme.paint("dim", `(attempts ${receipt.attempts})`)}${receipt.detail ? `: ${inline(receipt.detail)}` : ""}`;

  const lines = [
    richTaskHeader(task, theme),
    subRow(
      [
        `${theme.paint("dim", "Kind:")}     ${inline(task.kind)}${task.parentId === null ? "" : theme.paint("dim", ` (from #${task.parentId})`)}`,
        `${theme.paint("dim", "Target:")}   ${targetStyled}`,
        `${theme.paint("dim", "Session:")}  ${theme.paint("dim", `${inline(task.agentId)} on ${inline(task.host)}`)}`,
        `${theme.paint("dim", "Request:")}  ${theme.paint("dim", `${inline(task.requestScope)} ${inline(task.requestId)}`)}`,
        `${theme.paint("dim", "Delivery:")} ${deliveryStyled}`,
        `${theme.paint("dim", "Created:")}  ${theme.paint("dim", inline(task.createdAt))}`,
      ].join("\n"),
      theme,
    ),
  ];
  if (task.kind !== "attached") {
    lines.push("", theme.paint("dim", "Prompt:"), indent(sanitizeTerminalText(task.prompt), "  "));
  }
  if (task.result !== null) {
    const cleanReply = sanitizeTerminalText(task.result).trim();
    lines.push("", theme.paint("dim", "Reply:"), ...(cleanReply ? [indent(cleanReply, "  ")] : []));
  }
  if (task.error !== null) {
    const cleanError = sanitizeTerminalText(task.error).trim();
    if (cleanError) lines.push(subRow(paintLines("forge", cleanError, theme), theme));
  }
  for (const d of detail.decisions) {
    lines.push(
      d.outcome === "assigned"
        ? subRow(
            `${theme.paint("dim", `${d.ordinal}.`)} assigned ${theme.paint("bold", inline(d.member))} → ${theme.paint("bold", `#${d.childTaskId ?? "?"}`)}${sep(theme)}${cleanLine(d.instructions, 80, theme)}`,
            theme,
          )
        : subRow(
            `${theme.paint("dim", `${d.ordinal}.`)} ${paintStatus("rejected", theme)} ${theme.paint("bold", inline(d.member))}: ${inline(d.reason ?? "")}`,
            theme,
          ),
    );
  }
  for (const child of detail.children) {
    lines.push(
      subRow(
        `${dot(child.status, theme)} ${theme.paint("bold", inline(child.friend))} ${theme.paint("dim", `#${child.id}`)}${sep(theme)}${theme.paint("dim", inline(child.kind))}${sep(theme)}${paintStatus(child.status, theme)}`,
        theme,
      ),
    );
  }
  return lines.join("\n") + "\n";
};

export const formatDirectory = (
  sessions: ReadonlyArray<SessionSummary>,
  inbox: boolean,
  runtimeName = "paseo",
  theme: Theme = plainTheme,
): string => {
  if (!sessions.length)
    return inbox
      ? "Nothing needs attention.\n"
      : `No matching ${runtimeLabel(runtimeName)} sessions.\n`;
  const attention = sessions.filter((s) => s.action).length;
  const running = sessions.filter((s) => s.status === "running").length;
  const directories = new Set(sessions.map((s) => s.cwd)).size;
  const segments = [
    sessions.length + (sessions.length === 1 ? " session" : " sessions"),
    directories + (directories === 1 ? " directory" : " directories"),
    theme.rich && running > 0 ? theme.paint("signal", `${running} running`) : `${running} running`,
    (() => {
      const label = attention + (attention === 1 ? " needs attention" : " need attention");
      return theme.rich && attention > 0 ? theme.paint("signal", label) : label;
    })(),
  ];
  const heading = segments.join(theme.rich ? sep(theme) : " · ");
  return (
    heading +
    "\n" +
    table(
      ["STATUS", "FRIEND", "TASK", "DIRECTORY", "SESSION", "SUMMARY / NEXT ACTION"],
      sessions.map((s) => [
        s.status,
        s.friend ?? "—",
        s.taskId ? `#${s.taskId}` : "—",
        cleanLine(s.cwd.split(/[\\/]/u).at(-1) ?? s.cwd, 28, theme),
        s.agentId,
        cleanLine(s.summary, 72, theme) +
          (s.action ? ` · ${theme.rich ? inline(s.action) : s.action}` : ""),
      ]),
      theme,
    ) +
    sessions
      .filter((s) => s.workspace)
      .map(
        (s) =>
          `Edits for ${theme.rich ? inline(s.agentId) : s.agentId}: ${
            theme.rich ? inline(s.workspace?.path ?? "") : s.workspace?.path
          }\n`,
      )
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

export function formatCoordinator(data: unknown, theme: Theme = plainTheme): string {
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
        theme,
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
      theme,
    );
  }
  const row = data as Fields;
  if ("running" in row || "days" in row) {
    const lines: string[] = [];
    if ("running" in row) {
      lines.push(
        row["running"]
          ? (row["switchedFrom"]
              ? "Switched GetTomo daemon to " + String(row["cwd"])
              : "GetTomo daemon running") +
              " (PID " +
              String(row["pid"]) +
              ")"
          : "GetTomo daemon stopped",
      );
      if (row["running"] && typeof row["cwd"] === "string") lines.push("Project: " + row["cwd"]);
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

export const formatRuns = (entries: ReadonlyArray<RunEntry>, theme: Theme = plainTheme): string =>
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
                cleanLine(e.run.prompt, 50, theme),
              ]
            : [`#${e.id}`, "unreadable", "-", "-", "-", cleanLine(e.problem, 50, theme)],
        ),
        theme,
      );

export const formatRun = (view: RunView, theme: Theme = plainTheme): string => {
  const { run, plan } = view;
  if (!theme.rich) {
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
                : `#${s.taskId}` +
                  (s.attempts.length > 1 ? ` (retry of #${s.attempts.at(-2)})` : ""),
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
  }

  const leadDetail =
    run.leadTask === null
      ? theme.paint("dim", "not sent yet")
      : `${theme.paint("dim", `task #${run.leadTask}`)} (${paintStatus(plan?.lead.status ?? "unknown", theme)})`;
  const metaRows = [
    `${theme.paint("dim", "Lead:")}    ${leadDetail}`,
    `${theme.paint("dim", "Project:")} ${inline(run.cwd)}`,
    ...(run.note && run.note !== "closed"
      ? [`${theme.paint("dim", "Note:")}    ${cleanLine(run.note, 200, theme)}`]
      : []),
  ];
  const lines = [
    `${dot(run.state, theme)} ${theme.paint("iris", `@${inline(run.group)}`)} ${theme.paint("dim", `Run #${run.id}`)}${sep(theme)}${paintStatus(run.state, theme)} ${theme.paint("dim", `(limit ${run.limit})`)}`,
    subRow(metaRows.join("\n"), theme),
  ];
  if (plan?.problem) {
    lines.push(subRow(theme.paint("forge", `Plan problem: ${inline(plan.problem)}`), theme));
  }
  if (plan?.slots.length) {
    const slotTable = table(
      ["#", "MEMBER", "STATE", "TASK", "AFTER", "INSTRUCTIONS"],
      plan.slots.map((s) => [
        String(s.ordinal),
        s.member + (s.capability ? ` (${s.capability})` : ""),
        s.state,
        s.taskId === null
          ? "-"
          : `#${s.taskId}` + (s.attempts.length > 1 ? ` (retry of #${s.attempts.at(-2)})` : ""),
        s.dependsOn.join(",") || "-",
        cleanLine(s.instructions, 50, theme),
      ]),
      theme,
    ).trimEnd();
    lines.push(subRow(slotTable, theme));
  }
  if (plan?.synthesis) {
    lines.push(
      subRow(
        `${dot(plan.synthesis.status, theme)} Final report: ${theme.paint("dim", `task #${plan.synthesis.id}`)}${sep(theme)}${paintStatus(plan.synthesis.status, theme)}`,
        theme,
      ),
    );
  } else if (plan?.synthesisRequested) {
    lines.push(subRow(theme.paint("dim", "Final report: after every assignment succeeds"), theme));
  }
  return lines.join("\n") + "\n";
};
