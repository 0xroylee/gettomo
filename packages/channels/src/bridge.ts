import { Friends, Ledger, type TurnReport } from "@uragentfriends/core";
import type { Execute } from "./config.ts";
import type { Transport } from "./socket.ts";
import type { Message, Pairing, Store } from "./state.ts";

const stampPattern = /^\d{1,16}\.\d{1,9}$/;
const key = (p: Pairing, m: Message) =>
  ["slack", p.team, p.bot, p.owner, m.channel, m.stamp].join(":");
const active = (s: Store, p: Pairing, m: Message) =>
  s.current()?.id === p.id &&
  (m.channel.startsWith("D") ? m.revision === p.id : s.binding(m.channel)?.revision === m.revision);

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
  const root = thread ?? ts;
  const dm = channel.startsWith("D");
  const binding = s.binding(channel);
  if (!dm && !binding) return;
  let prompt = text.trim();
  const mention = "<@" + p.bot + ">";
  const addressed = prompt.startsWith(mention);
  if (addressed) prompt = prompt.slice(mention.length).trim();
  if (!prompt) return;
  const revision = dm ? p.id : binding!.revision;
  const previous = s.db
    .query<Message, [string, string, string]>(
      "SELECT * FROM messages WHERE pairing=? AND channel=? AND root=? ORDER BY id DESC LIMIT 1",
    )
    .get(p.id, channel, root);
  let target = previous?.target;
  if (previous) {
    if (previous.revision !== revision || previous.stamp >= ts) return;
  } else {
    // A reply in an unrelated thread must never start a new task.
    if (root !== ts || (!dm && !addressed)) return;
    if (dm) {
      const match = /^(@?[a-z][a-z0-9-]{0,31}):\s+([\s\S]+)$/.exec(prompt);
      target = match?.[1] ?? p.dm ?? "";
      if (match) prompt = match[2]!;
    } else target = binding!.target;
  }
  s.db.run(
    `INSERT INTO messages(pairing,channel,stamp,root,target,revision,prompt,previous)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(pairing,channel,stamp) DO NOTHING`,
    [p.id, channel, ts, root, target ?? "", revision, prompt, previous?.id ?? null],
  );
}

function summarize(report: TurnReport, share: boolean) {
  const tasks = [
    report.task,
    ...report.assignments.flatMap((a) => (a.child ? [a.child.task] : [])),
  ];
  const blocked =
    report.error ||
    report.assignmentProblem ||
    report.assignments.some((a) => a.outcome === "rejected" || a.child?.error) ||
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
      share && t.status === "completed" && t.result
        ? t.result.split("```friends-assignments")[0]?.trim()
        : "";
    return "[" + t.friend + "] #" + t.id + " " + t.status + (result ? "\n" + result : "");
  });
  if (state === "attention") lines.push("Answer in Paseo to continue.");
  if (blocked) lines.push("Check this task locally with friends task " + report.task.id + ".");
  return { state, text: lines.join("\n") };
}

// Only the daemon holding the coordinator lock drains this queue. Persist before
// posting. An ambiguous Slack post never replays a coding task or posts twice.
export async function drain(s: Store, p: Pairing, client: Transport, execute: Execute) {
  const m = s.db
    .query<Message, [string, number]>(`SELECT * FROM messages WHERE pairing=? AND due<=?
    AND state IN ('queued','waiting','attention') ORDER BY due,id LIMIT 1`)
    .get(p.id, Date.now());
  if (!m) return;
  const finish = async (state: string, text: string, task = m.task) => {
    const delay = state === "attention" ? 5000 : 1000;
    s.db.run("UPDATE messages SET state=?,due=?,task=?,prompt='' WHERE id=? AND pairing=?", [
      state,
      Date.now() + delay,
      task,
      m.id,
      p.id,
    ]);
    if (text && active(s, p, m)) await client.post(m.channel, text, m.root);
  };
  if (!active(s, p, m)) return finish("blocked", "");
  if (!m.target)
    return finish(
      "blocked",
      "Start a new DM with max: your request or @engineering: your request.",
    );
  const previous =
    m.previous === null
      ? null
      : s.db
          .query<Message, [number, string, string, string]>(
            "SELECT * FROM messages WHERE id=? AND pairing=? AND channel=? AND root=?",
          )
          .get(m.previous, p.id, m.channel, m.root);
  if (previous && ["waiting", "queued", "attention"].includes(previous.state)) {
    s.db.run("UPDATE messages SET due=? WHERE id=?", [Date.now() + 1500, m.id]);
    return;
  }
  if (
    m.previous !== null &&
    (!previous?.task || previous.state !== "done" || previous.target !== m.target)
  )
    return finish(
      "blocked",
      "Previous turn blocked. Check Friends locally and start a new thread.",
    );
  const requestId = key(p, m);
  let report: TurnReport;
  try {
    const base = m.task ? m : previous;
    if (base?.task) {
      const task = await execute(Ledger.use((ledger) => ledger.getTask(base.task!)));
      if (task.requestId !== key(p, base) || task.target !== m.target)
        throw new Error("Invalid Slack link");
    }
    if (!active(s, p, m)) return finish("blocked", "");
    if (m.task) {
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
      "Could not confirm this turn. Check friends tasks and Paseo before retrying.",
    );
  }
  const { state, text } = summarize(
    report,
    m.channel.startsWith("D") || s.binding(m.channel)?.share === 1,
  );
  await finish(state, state === m.state ? "" : text, report.task.id);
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
          ? "needs permission in Paseo"
          : "needs attention in Friends";
    await client.post(
      destination,
      "[" + report.task.friend + "] #" + report.task.id + " " + status + ".",
    );
  }
}
