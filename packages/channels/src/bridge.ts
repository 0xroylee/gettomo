import {
  AgentRuntime,
  ASSIGNMENT_FENCE,
  Friends,
  Ledger,
  nameProblem,
  runtimeLabel,
  type TurnReport,
  type Blocker,
} from "@gettomo/core";
import { Effect } from "effect";
import {
  parseCommand,
  continueCommand,
  commandFailure,
  followRun,
  isRunCommand,
} from "./commands.ts";
import type { Execute } from "./config.ts";
import type { Transport } from "./socket.ts";
import type { Message, Pairing, Store } from "./state.ts";

const stampPattern = /^\d{1,16}\.\d{1,9}$/;
const key = (s: Store, p: Pairing, m: Message) =>
  [s.network, p.team, p.bot, p.owner, m.channel, m.stamp].join(":");
const active = (s: Store, p: Pairing, m: Message) =>
  s.current()?.id === p.id &&
  (m.channel.startsWith("D") ? m.revision === p.id : s.binding(m.channel)?.revision === m.revision);

// A worker or synthesis belongs to the Slack turn that dispatched it.
// Validate the original message against the ledger before posting any metadata.
export async function announceStall(
  s: Store,
  p: Pairing,
  client: Pick<Transport, "post">,
  execute: Execute,
  alert: Blocker,
) {
  if (
    s.db
      .query("SELECT 1 FROM notices WHERE pairing=? AND task=? AND at=?")
      .get(p.id, alert.task, alert.at)
  )
    return;
  if (
    !s.db
      .query("SELECT 1 FROM messages WHERE pairing=? AND state IN ('waiting','attention') LIMIT 1")
      .get(p.id)
  )
    return;
  const work = await execute(Ledger.use((l) => l.conversation(alert.task))).catch(() => null);
  const task = work?.tasks.find((t) => t.id === alert.task);
  if (
    !task ||
    task.host !== alert.host ||
    task.agentId !== alert.agent ||
    task.friend !== alert.friend
  )
    return;
  const turn =
    task.kind === "delegated" || task.kind === "synthesis"
      ? work?.tasks.find((t) => t.id === task.parentId)
      : task;
  if (!turn) return;
  const m = s.db
    .query<Message, [string, number]>(
      "SELECT * FROM messages WHERE pairing=? AND task=? AND state IN ('waiting','attention')",
    )
    .get(p.id, turn.id);
  if (!m || turn.requestId !== key(s, p, m) || turn.target !== m.target || !active(s, p, m)) return;
  s.db.run("INSERT OR REPLACE INTO notices VALUES(?,?,?,?)", [
    p.id,
    alert.task,
    alert.at,
    m.channel,
  ]);
  const label = runtimeLabel((await execute(AgentRuntime.use(Effect.succeed))).name);
  await client.post(
    m.channel,
    "[" +
      alert.friend +
      "] #" +
      alert.task +
      " has no reported progress. Inspect the session in " +
      label +
      ".",
    () => active(s, p, m),
    m.root,
  );
}

export function receive(s: Store, p: Pairing, body: Record<string, unknown>) {
  const event = body["event"];
  if (
    body["type"] !== "event_callback" ||
    body["team_id"] !== p.team ||
    body["is_ext_shared_channel"] ||
    !event ||
    typeof event !== "object" ||
    s.current()?.id !== p.id
  )
    return;
  const permissions = body["authorizations"];
  if (
    !Array.isArray(permissions) ||
    !permissions.some((a) => a?.user_id === p.bot && a.is_bot === true && a.team_id === p.team)
  )
    return;
  const e = event as Record<string, unknown>;
  const { channel, text, ts, thread_ts: thread, user, type } = e;
  if (
    (type !== "message" && type !== "app_mention") ||
    user !== p.owner ||
    user === p.bot ||
    e["bot_id"] ||
    e["subtype"] ||
    e["app_id"] ||
    (e["team"] !== undefined && e["team"] !== p.team) ||
    typeof text !== "string" ||
    typeof channel !== "string" ||
    !/^[DCG][A-Z0-9]+$/.test(channel) ||
    typeof ts !== "string" ||
    !stampPattern.test(ts) ||
    (thread !== undefined && (typeof thread !== "string" || !stampPattern.test(thread)))
  )
    return;
  const mention = "<@" + p.bot + ">";
  const trimmed = text.trim();
  const addressed = trimmed.startsWith(mention);
  enqueue(
    s,
    p,
    channel,
    ts,
    thread ?? ts,
    addressed ? trimmed.slice(mention.length) : trimmed,
    addressed,
  );
}

// Every transport authenticates its own envelope before entering the shared queue.
export function enqueue(
  s: Store,
  p: Pairing,
  channel: string,
  ts: string,
  root: string,
  text: string,
  addressed: boolean,
) {
  if (s.current()?.id !== p.id) return;
  if (
    s.db
      .query("SELECT 1 FROM retired WHERE team=? AND channel=? AND stamp=?")
      .get(p.team, channel, ts)
  )
    return;
  const dm = channel.startsWith("D");
  const binding = s.binding(channel);
  if (!dm && !binding) return;
  let prompt = text.trim();
  if (!prompt) return;
  const revision = dm ? p.id : binding!.revision;
  const previous = s.db
    .query<Message, [string, string, string]>(
      "SELECT * FROM messages WHERE pairing=? AND channel=? AND root=? ORDER BY id DESC LIMIT 1",
    )
    .get(p.id, channel, root);
  let target = previous?.target;
  let command = previous?.command ?? null;
  if (previous) {
    // Process distinct replies in arrival order. Slack may redeliver an
    // older event after a newer one. The unique message key handles repeats.
    if (previous.revision !== revision) return;
  } else {
    // A reply in an unrelated thread must never start a new task.
    if (root !== ts || (!dm && !addressed)) return;
    const parsed = parseCommand(prompt, dm, s.network === "slack");
    if (parsed) {
      if (!dm) return;
      command = parsed.command;
      prompt = parsed.prompt;
    } else if (dm) {
      const match = /^(\S+?):\s+([\s\S]+)$/.exec(prompt);
      const label = match?.[1];
      const explicit =
        label &&
        !(label.startsWith("@")
          ? nameProblem("group", label.slice(1))
          : nameProblem("friend", label));
      if (explicit) {
        target = label;
        prompt = match![2]!;
      } else if (s.current()?.suggestions === 1) command = "suggest";
      else target = p.dm ?? "";
    } else target = binding!.target;
  }
  s.db.run(
    `INSERT INTO messages(pairing,channel,stamp,root,target,revision,prompt,previous,command,anchor)
    VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(pairing,channel,stamp) DO NOTHING`,
    [
      p.id,
      channel,
      ts,
      root,
      target ?? "",
      revision,
      prompt,
      previous?.id ?? null,
      command,
      previous?.anchor ?? null,
    ],
  );
}

function summarize(report: TurnReport, share: boolean, label = "the runtime") {
  const tasks = [
    report.task,
    ...report.assignments.flatMap((a) => (a.child ? [a.child.task] : [])),
    ...(report.synthesis ? [report.synthesis.task] : []),
  ];
  const blocked =
    report.error ||
    report.assignmentProblem ||
    report.synthesis?.error ||
    report.assignments.some(
      (a) => a.outcome === "rejected" || a.outcome === "blocked" || a.child?.error,
    ) ||
    tasks.some((t) => !["running", "completed", "needs-attention"].includes(t.status));
  const state = tasks.some((t) => t.status === "needs-attention")
    ? "attention"
    : tasks.some((t) => t.status === "running")
      ? "waiting"
      : blocked
        ? "blocked"
        : "done";
  const lines = tasks.map((t) => {
    const result =
      share &&
      (!report.synthesisRequested || report.synthesis?.task.id === t.id) &&
      t.status === "completed" &&
      t.result
        ? t.result.split("```" + ASSIGNMENT_FENCE)[0]?.trim()
        : "";
    return "[" + t.friend + "] #" + t.id + " " + t.status + (result ? "\n" + result : "");
  });
  for (const a of report.assignments) {
    if (a.outcome === "waiting" || a.outcome === "blocked")
      lines.push(share ? `[${a.member}] ${a.outcome} (${a.reason})` : `Assignment ${a.outcome}`);
  }
  if (state === "attention") lines.push("Answer in " + label + " to continue.");
  if (blocked) lines.push("Check this task locally with gettomo task " + report.task.id + ".");
  return { state, text: lines.join("\n"), tasks };
}

// Bound the number of posts per update. Keep long reviews readable in DMs
// without sending a burst of messages into a shared conversation.
function replyParts(text: string, dm: boolean, commands: string) {
  const parts: string[] = [];
  const limit = 3500;
  const count = dm ? 3 : 1;
  while (text.length > limit && parts.length < count - 1) {
    const newline = text.lastIndexOf("\n", limit - 1);
    const cut = newline > limit / 2 ? newline + 1 : limit;
    const chunk = text.slice(0, cut).replace(/[\uD800-\uDBFF]$/, "");
    parts.push(chunk);
    text = text.slice(chunk.length);
  }
  if (text.length > limit) {
    const hint = "\n… Full output locally: " + commands.slice(0, 500);
    text = text.slice(0, limit - hint.length).trimEnd() + hint;
  }
  parts.push(text);
  return parts;
}

/** Slack answered and refused the request, so the message was definitely not posted. */
const notPosted = (error: unknown) => {
  const detail = error as { code?: unknown; data?: { error?: unknown } } | null;
  if (detail?.code === "slack_webapi_rate_limited_error") return true;
  // A server error can arrive after Slack accepted the message.
  if (detail?.code !== "slack_webapi_platform_error") return false;
  const reason = detail.data?.error;
  return reason === "channel_not_found" || reason === "not_in_channel" || reason === "ratelimited";
};

// Only the daemon holding the coordinator lock drains this queue. Persist before
// posting. An ambiguous Slack post never replays a coding task or posts twice.
export async function drain(
  s: Store,
  p: Pairing,
  client: Pick<Transport, "post">,
  execute: Execute,
) {
  const m = s.db
    .query<Message, [string, number]>(`SELECT * FROM messages WHERE pairing=? AND due<=?
    AND state IN ('queued','waiting','attention','following') ORDER BY due,id LIMIT 1`)
    .get(p.id, Date.now());
  if (!m) return;
  const finish = async (state: string, text: string, task = m.task, commands = "") => {
    const delay = state === "attention" ? 5000 : state === "following" ? 2000 : 1000;
    s.db.run("UPDATE messages SET state=?,due=?,task=?,prompt='' WHERE id=? AND pairing=?", [
      state,
      Date.now() + delay,
      task,
      m.id,
      p.id,
    ]);
    if (!text) return;
    // Discord splits full channel answers at the transport limit and rechecks the binding per post.
    const fullDiscord =
      s.network === "discord" && m.channel.startsWith("C") && s.binding(m.channel)?.share === 1;
    const parts = fullDiscord ? [text] : replyParts(text, m.channel.startsWith("D"), commands);
    for (const [i, part] of parts.entries()) {
      if (i) await Bun.sleep(1000);
      if (!active(s, p, m)) return;
      await client.post(m.channel, part, () => active(s, p, m), m.root);
    }
  };
  const damaged = () => {
    s.db.run("UPDATE messages SET state='damaged' WHERE pairing=? AND id=?", [p.id, m.id]);
  };
  // A followed run is a top-level Slack `run #N` DM with no task of its own.
  const following = m.state === "following";
  if (
    (following &&
      (s.network !== "slack" ||
        !/^run #\d+$/.test(m.command ?? "") ||
        m.previous !== null ||
        m.task !== null ||
        !m.channel.startsWith("D"))) ||
    (m.anchor !== null && !m.command) ||
    (m.stamp === m.root) !== (m.previous === null) ||
    (!following && (m.task === null) !== (m.state === "queued")) ||
    (m.task !== null && (!Number.isSafeInteger(m.task) || m.task < 1))
  )
    return damaged();
  if (!active(s, p, m)) return finish("blocked", "");
  if (following) {
    // One final reply in the same owner thread, then the follow ends.
    const text = await followRun(m.command!, execute).catch(() => undefined);
    if (text === null) {
      s.db.run("UPDATE messages SET due=? WHERE id=? AND pairing=?", [
        Date.now() + 2000,
        m.id,
        p.id,
      ]);
      return;
    }
    const reply = text ?? "Cannot read this run. Check it locally with gettomo run show.";
    // Record the attempt first: a restart during the post never posts again.
    s.db.run(
      "UPDATE messages SET state='posting',prompt='' WHERE id=? AND pairing=? AND state='following'",
      [m.id, p.id],
    );
    try {
      await client.post(m.channel, reply, () => active(s, p, m), m.root);
      s.db.run("UPDATE messages SET state='info' WHERE id=? AND pairing=?", [m.id, p.id]);
    } catch (error) {
      // Only a refusal Slack reported (ok:false or rate limited) proves nothing was posted;
      // that reply is tried again later. Any other failure may have posted: it is not retried.
      s.db.run("UPDATE messages SET state=?,due=? WHERE id=? AND pairing=?", [
        notPosted(error) ? "following" : "info",
        Date.now() + 2000,
        m.id,
        p.id,
      ]);
    }
    return;
  }
  if (!m.target && !m.command)
    return finish(
      "blocked",
      "Start a new DM with max: your request or @engineering: your request.",
    );
  const previous =
    m.previous === null
      ? null
      : s.db
          .query<Message, [string, string, string, number]>(
            "SELECT * FROM messages WHERE pairing=? AND channel=? AND root=? AND id<? ORDER BY id DESC LIMIT 1",
          )
          .get(p.id, m.channel, m.root, m.id);
  if (
    m.previous !== null &&
    (!previous ||
      previous.id !== m.previous ||
      previous.revision !== m.revision ||
      previous.target !== m.target ||
      previous.command !== m.command ||
      previous.anchor !== m.anchor ||
      previous.state === "damaged")
  )
    return damaged();
  if (previous && ["waiting", "queued", "attention"].includes(previous.state)) {
    s.db.run("UPDATE messages SET due=? WHERE id=?", [Date.now() + 1500, m.id]);
    return;
  }
  if (previous?.state === "done" && !previous.task) return damaged();
  if (previous?.state === "info" || previous?.state === "following")
    return finish("info", "Start a new DM with link #12 or resume #12 <prompt>.");
  if (previous?.state === "linked" && previous.task !== null) return damaged();
  if (
    previous &&
    previous.state !== "done" &&
    !(
      previous.state === "linked" &&
      previous.previous === null &&
      previous.command?.startsWith("link #")
    )
  )
    return finish(
      "blocked",
      "Previous turn blocked. Check GetTomo locally and start a new thread.",
    );
  const requestId = key(s, p, m);
  const base = m.task ? m : previous;
  if (base?.task) {
    const id = base.task;
    const conversation = await execute(Ledger.use((ledger) => ledger.conversation(id))).catch(
      () => null,
    );
    const task = conversation?.tasks.find((t) => t.id === id);
    if (!task || task.requestId !== key(s, p, base) || task.target !== m.target) return damaged();
  }
  const label = runtimeLabel(
    (await execute(AgentRuntime.use(Effect.succeed)).catch(() => ({ name: "" }))).name,
  );
  let report: TurnReport;
  try {
    if (!active(s, p, m)) return finish("blocked", "");
    if (m.command) {
      if (!m.channel.startsWith("D")) return damaged();
      const outcome = await continueCommand(s, p, m, previous, execute, requestId, () =>
        active(s, p, m),
      ).catch(() => null);
      if (!outcome) return finish("blocked", commandFailure);
      if (!outcome.report)
        return finish(
          "follow" in outcome && outcome.follow && isRunCommand(m.command)
            ? "following"
            : outcome.linked
              ? "linked"
              : "info",
          outcome.text,
        );
      report = outcome.report;
    } else if (m.task) {
      report = await execute(Friends.resume({ taskId: m.task, wait: true, timeoutMs: 250 }));
    } else {
      const options = { prompt: m.prompt, requestId, wait: false, timeoutMs: 1000 };
      report = await execute(
        previous?.task
          ? Friends.resume({ ...options, taskId: previous.task })
          : Friends.ask({ ...options, target: m.target }),
      );
    }
  } catch {
    return finish(
      "blocked",
      "Could not confirm this turn. Check gettomo tasks and " + label + " before retrying.",
    );
  }
  const { state, text, tasks } = summarize(
    report,
    m.channel.startsWith("D") || s.binding(m.channel)?.share === 1,
    label,
  );
  await finish(
    state,
    state === m.state ? "" : text,
    report.task.id,
    tasks.map((t) => "gettomo task " + t.id).join(", "),
  );
  const destination = s.current()?.notify;
  if (
    destination &&
    destination !== m.channel &&
    active(s, p, m) &&
    state !== m.state &&
    state !== "waiting"
  ) {
    const status =
      state === "done"
        ? "completed"
        : state === "attention"
          ? "needs permission in " + label
          : "needs attention in GetTomo";
    await client.post(
      destination,
      "[" + report.task.friend + "] #" + report.task.id + " " + status + ".",
      () => active(s, p, m) && s.current()?.notify === destination,
    );
  }
}
