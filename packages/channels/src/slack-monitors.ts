import {
  createMonitor,
  FriendsError,
  Ledger,
  monitorCreator,
  parseMonitorCheck,
  monitorState,
  MonitorStore,
  type Monitor,
} from "@gettomo/core";
import { Effect } from "effect";
import { socket, type Execute } from "./config.ts";
import type { Store, Pairing, Message } from "./state.ts";
import type { Transport } from "./socket.ts";
import { channelGone, notPosted } from "./bridge-checklist.ts";
import { key } from "./bridge-ingress.ts";
import { DeliveryPrecheckError } from "./bot-api.ts";
import { monitorCommand } from "./commands.ts";
import { escapeSlack } from "./format.ts";
import { chatAccess } from "./chat-access.ts";

const delivery = {
  posting: "posting",
  sent: "sent",
  ambiguous: "ambiguous",
  gone: "gone",
  skipped: "skipped",
  closed: "closed",
} as const;
type State = (typeof delivery)[keyof typeof delivery] | null;
interface Row {
  channel: string;
  thread: string | null;
  revision: string;
  status_state: State;
  status_stamp: string | null;
  shown: string | null;
  return_state: State;
  retry_at: number | null;
}
const day = 86400000;
const recent = (m: Monitor) => !m.endedAt || Date.parse(m.endedAt) >= Date.now() - day;
const plain = (value: string) => value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ");
const summary = (m: Monitor, result = m.lastText) =>
  `#m${m.id} ${plain(m.title)} · ${m.state} · ${plain(result ?? "No result yet")}`;
const status = (m: Monitor) =>
  summary(m) +
  `\nEvery ${m.interval}s · deadline ${m.deadline}\nLast check ${m.lastCheckedAt ?? "pending"} · errors ${m.consecutiveErrors}`;
const list = (execute: Execute) =>
  execute(
    MonitorStore.use((store) =>
      store.snapshot
        ? store.snapshot()
        : Effect.map(store.list(), (entries) => ({ generation: "", entries })),
    ),
  );
const watchKey = (p: Pairing, channel: string, stamp: string) =>
  ["slack", p.id, channel, stamp].join(":");

async function listing(s: Store, execute: Execute) {
  const { generation, entries: all } = await list(execute);
  const entries = all.filter((m): m is Monitor => "state" in m && recent(m)).toReversed();
  if (!entries.length) return "No monitors.";
  const marked: { m: Monitor; marker: string }[] = [];
  const ordinary: typeof marked = [];
  const lookup = s.db.query<Pick<Row, "return_state">, [number, string]>(
    "SELECT return_state FROM monitor_deliveries WHERE id=? AND generation=?",
  );
  for (const m of entries) {
    const result = lookup.get(m.id, generation)?.return_state;
    const marker =
      !m.endedAt ||
      m.state === monitorState.stopped ||
      result === delivery.sent ||
      result === delivery.closed
        ? ""
        : result === delivery.gone
          ? " (return not delivered)"
          : " (return unconfirmed)";
    (marker ? marked : ordinary).push({ m, marker });
  }
  const lines: string[] = [];
  let remaining = 3400;
  for (const { m, marker } of marked.concat(ordinary)) {
    const preview = m.lastText && Array.from(m.lastText).slice(0, 120).join("");
    const line = summary(m, preview) + marker;
    remaining -= escapeSlack(line).length + 1;
    if (remaining < 0) {
      const omitted = entries.length - lines.length;
      const unseen = marked.length - lines.length;
      lines.push(
        unseen > 0
          ? `${omitted} omitted, ${unseen} with an undelivered or unconfirmed return.`
          : `${omitted} omitted.`,
      );
      break;
    }
    lines.push(line);
  }
  return lines.join("\n");
}

export async function runMonitorCommand(s: Store, p: Pairing, m: Message, execute: Execute) {
  try {
    if (m.command === monitorCommand.list) return await listing(s, execute);
    if (m.command === monitorCommand.stop) {
      const id = Number(m.prompt);
      if (!Number.isSafeInteger(id) || id < 1) return "Unknown monitor.";
      await execute(MonitorStore.use((store) => store.stop(id, new Date().toISOString())));
      return `Stopped #m${id}.`;
    }
    const [recipe = "", ...args] = m.prompt.split(/\s+/);
    await execute(
      createMonitor({
        ...parseMonitorCheck(recipe, args),
        creator: monitorCreator.chat,
        requestId: watchKey(p, m.channel, m.stamp),
      }),
    );
    // The pass owns the only reply, including after a crash between add and finish.
    return null;
  } catch (error) {
    const reason =
      error instanceof FriendsError ? plain(error.message) : "Monitor store unavailable.";
    return m.command === monitorCommand.watch ? "Not started: " + reason : reason;
  }
}

type Link = Pick<Message, "channel" | "root" | "revision">;
const retryDelay = 30_000;
const linkWindow = 10 * 60_000;
const taskMessage = (s: Store, p: Pairing, task: number) =>
  s.db
    .query<Message, [string, number]>(
      "SELECT * FROM messages WHERE pairing=? AND task=? ORDER BY id LIMIT 1",
    )
    .get(p.id, task);

function visibleLink(s: Store, p: Pairing, msg: Message): Link | null {
  if (!chatAccess(s, p, msg.channel, msg.revision)?.share) return null;
  if (
    !msg.channel.startsWith("D") &&
    (msg.state !== "done" || s.turn(msg.id)?.final_state !== delivery.sent)
  )
    return null;
  const root = msg.root.startsWith("native:") ? msg.anchor : msg.root;
  return root ? { channel: msg.channel, revision: msg.revision, root } : null;
}

// null means private delivery. undefined leaves this monitor unbound until its
// own Slack turn finishes publishing or its ten-minute window expires.
async function findLink(
  s: Store,
  p: Pairing,
  m: Monitor,
  execute: Execute,
): Promise<Link | null | undefined> {
  if (m.creator === monitorCreator.chat) {
    const [, pairing, channel, stamp] = m.requestId.split(":");
    if (channel && stamp && pairing === p.id && m.requestId === watchKey(p, channel, stamp))
      return s.db
        .query<Link, [string, string, string, string]>(
          "SELECT channel,root,revision FROM messages WHERE pairing=? AND channel=? AND stamp=? AND command=?",
        )
        .get(p.id, channel, stamp, monitorCommand.watch);
  }
  const task = m.task;
  if (task === null) return null;
  const young = Date.now() - Date.parse(m.createdAt) < linkWindow;
  let msg = taskMessage(s, p, task);
  if (
    !msg &&
    young &&
    s.db.query("SELECT 1 FROM messages WHERE pairing=? AND state='queued' LIMIT 1").get(p.id)
  ) {
    const saved = await execute(Ledger.use((l) => l.getTask(task))).catch(() => null);
    // Re-read after the await in case drain attached the task in the meantime.
    msg = taskMessage(s, p, task);
    if (
      !msg &&
      saved &&
      s.db
        .query<Message, [string]>(
          "SELECT * FROM messages WHERE pairing=? AND state='queued' AND task IS NULL",
        )
        .all(p.id)
        .some((row) => key(s, p, row) === saved.requestId)
    )
      return undefined;
  }
  if (!msg) return null;
  const link = visibleLink(s, p, msg);
  if (link) return link;
  if (
    young &&
    chatAccess(s, p, msg.channel, msg.revision)?.share &&
    (msg.state === "waiting" ||
      msg.state === "attention" ||
      s.turn(msg.id)?.final_state === delivery.posting)
  )
    return undefined;
  return null;
}

const phase = { status: "status", result: "return" } as const;
type Phase = (typeof phase)[keyof typeof phase];
function slackReason(error: unknown) {
  const e = error as { code?: string; data?: { error?: string } } | null;
  return e?.code === "slack_webapi_platform_error" ? (e.data?.error ?? "") : undefined;
}
const rateLimited = (reason: string) => reason === "ratelimited" || reason === "rate_limited";
function refusedEdit(error: unknown) {
  const reason = slackReason(error);
  return reason !== undefined && !rateLimited(reason);
}
// Server errors can follow an accepted post. Only these platform refusals
// prove that moving or retrying the post cannot create a duplicate.
const refusal = { destination: "destination", thread: "thread", permission: "permission" } as const;
function postRefusal(error: unknown) {
  switch (slackReason(error)) {
    case "channel_not_found":
    case "not_in_channel":
    case "is_archived":
      return refusal.destination;
    case "thread_not_found":
      return refusal.thread;
    case "no_permission":
    case "missing_scope":
    case "invalid_auth":
    case "token_revoked":
      return refusal.permission;
    default:
      return undefined;
  }
}
function gone(error: unknown) {
  return channelGone(error) || postRefusal(error) === refusal.destination;
}

async function deliver(
  s: Store,
  p: Pairing,
  client: Transport,
  m: Monitor,
  row: Row,
  generation: string,
  valid: () => boolean,
  ownerDm: () => Promise<string>,
) {
  if (!client.monitorText || !valid()) return;
  const ids: [number, string, string] = [m.id, generation, p.id];
  const due = !!m.endedAt && m.state !== monitorState.stopped && row.return_state === null;
  const shown = JSON.stringify([m.state, m.lastText, m.consecutiveErrors]);
  let waiting = false;
  const retry = () => {
    waiting = true;
    s.db.run("UPDATE monitor_deliveries SET retry_at=? WHERE id=? AND generation=? AND pairing=?", [
      Date.now() + retryDelay,
      ...ids,
    ]);
  };
  const fallback = () => {
    row.thread = null;
    row.channel = p.owner;
    row.revision = p.id;
    s.db.run(
      "UPDATE monitor_deliveries SET channel=?,revision=?,thread=NULL,status_state='gone',retry_at=NULL WHERE id=? AND generation=? AND pairing=?",
      [p.owner, p.id, ...ids],
    );
  };
  const permitted = () => {
    if (!valid()) return false;
    if (row.channel.startsWith("D")) return row.revision === p.id;
    if (m.task === null) return false;
    const msg = taskMessage(s, p, m.task);
    const link = msg && visibleLink(s, p, msg);
    return (
      link?.channel === row.channel && link.revision === row.revision && link.root === row.thread
    );
  };
  const missingThread = () => {
    row.thread = null;
    s.db.run(
      "UPDATE monitor_deliveries SET thread=NULL,status_state='gone',retry_at=NULL WHERE id=? AND generation=? AND pairing=?",
      ids,
    );
  };
  if (row.channel !== p.owner && !permitted()) fallback();
  // A task's DM must actually belong to this owner. The lookup is isolated
  // from ingress, including both pending requests and their cached outcome.
  if (row.channel === p.owner || row.channel.startsWith("D")) {
    if (!due && !row.thread) return;
    let channel: string;
    try {
      channel = await ownerDm();
    } catch (error) {
      if (gone(error)) {
        if (row.thread) fallback();
        if (due)
          s.db.run(
            "UPDATE monitor_deliveries SET return_state='gone' WHERE id=? AND generation=? AND pairing=? AND return_state IS NULL",
            ids,
          );
      } else retry();
      return;
    }
    if (!valid()) return;
    if (channel !== row.channel) {
      if (row.thread) fallback();
      row.channel = channel;
      s.db.run(
        "UPDATE monitor_deliveries SET channel=? WHERE id=? AND generation=? AND pairing=?",
        [channel, ...ids],
      );
    }
  }

  async function post(kind: Phase) {
    const result = kind === phase.result;
    if (!client.monitorText || !permitted()) return;
    if (
      !s.db.run(
        `UPDATE monitor_deliveries SET ${kind}_state='posting' WHERE id=? AND generation=? AND pairing=? AND ${kind}_state IS NULL`,
        ids,
      ).changes
    )
      return;
    let state: State = delivery.ambiguous;
    let stamp: string | undefined;
    try {
      const text = result ? summary(m) : status(m);
      try {
        stamp = await client.monitorText(
          row.channel,
          text,
          permitted,
          row.thread ? { thread: row.thread, broadcast: result } : {},
        );
      } catch (error) {
        if (!row.channel.startsWith("D") || !row.thread || postRefusal(error) !== refusal.thread)
          throw error;
        missingThread();
        if (!result) return;
        stamp = await client.monitorText(row.channel, text, permitted, {});
      }
      if (stamp) state = delivery.sent;
    } catch (error) {
      const reason = postRefusal(error);
      const unsent = error instanceof DeliveryPrecheckError;
      const platform = slackReason(error);
      if (!row.channel.startsWith("D") && (reason || unsent)) {
        // Slack refused the post or the preflight prevented it. Only in
        // these cases may a claimed return move to the owner's DM.
        fallback();
        if (!result) return;
        state = null;
      } else if (reason === refusal.destination || (unsent && error.kind === "blocked")) {
        state = delivery.gone;
        if (!result) {
          fallback();
          return;
        }
      } else if (
        reason === refusal.permission ||
        (platform === undefined ? notPosted(error) : rateLimited(platform))
      ) {
        state = null;
        retry();
      }
    }
    s.db.run(
      `UPDATE monitor_deliveries SET ${kind}_state=?,${kind}_stamp=?,shown=coalesce(?,shown) WHERE id=? AND generation=? AND pairing=? AND ${kind}_state='posting'`,
      [state, stamp ?? null, !result && stamp ? shown : null, ...ids],
    );
  }
  // After one wait, send a due return before retrying a failing status.
  if (due && row.retry_at !== null) return post(phase.result);
  if (row.thread && row.status_state === null) {
    await post(phase.status);
    if (row.channel === p.owner) return;
  } else if (
    row.thread &&
    row.status_state === delivery.sent &&
    row.status_stamp &&
    row.shown !== shown &&
    permitted()
  ) {
    // A crash can lose the acknowledgement even if Slack applied the edit.
    // Forget the previous display before sending, including for A -> B -> A.
    s.db.run(
      "UPDATE monitor_deliveries SET shown=NULL,retry_at=? WHERE id=? AND generation=? AND pairing=?",
      [Date.now() + retryDelay, ...ids],
    );
    try {
      if (await client.monitorText(row.channel, status(m), permitted, { stamp: row.status_stamp }))
        s.db.run(
          "UPDATE monitor_deliveries SET shown=?,retry_at=NULL WHERE id=? AND generation=? AND pairing=?",
          [shown, ...ids],
        );
      else retry();
    } catch (error) {
      if (
        gone(error) ||
        (!row.channel.startsWith("D") &&
          (refusedEdit(error) || error instanceof DeliveryPrecheckError))
      ) {
        fallback();
        return;
      }
      if (slackReason(error) === "thread_not_found") missingThread();
      else if (refusedEdit(error))
        s.db.run(
          "UPDATE monitor_deliveries SET status_state='gone',retry_at=NULL WHERE id=? AND generation=? AND pairing=?",
          ids,
        );
      else retry();
    }
  }
  if (due && !waiting) await post(phase.result);
}

async function pass(
  s: Store,
  p: Pairing,
  client: Transport,
  execute: Execute,
  connected: () => boolean,
) {
  const valid = () => {
    if (!connected() || s.damagedPairing()) return false;
    const saved = s.paired(p);
    return (
      saved?.owner === p.owner &&
      saved.bot === p.bot &&
      saved.team === p.team &&
      saved.botToken === p.botToken &&
      saved.appToken === p.appToken
    );
  };
  if (!valid() || !client.monitorOwnerDm) return;
  const { generation, entries } = await list(execute);
  // Single flight means a posting claim here outlived the request that owned it.
  for (const kind of Object.values(phase))
    s.db.run(
      `UPDATE monitor_deliveries SET ${kind}_state='ambiguous' WHERE generation=? AND pairing=? AND ${kind}_state='posting'`,
      [generation, p.id],
    );
  let dm: Promise<string> | undefined;
  const resolveOwner = client.monitorOwnerDm.bind(client);
  const ownerDm = () => (dm ??= resolveOwner(p.owner));
  for (const [index, m] of entries.entries()) {
    if (index && index % 50 === 0) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    if (!("state" in m)) continue;
    if (!connected()) return;
    try {
      let row = s.db
        .query<Row, [number, string]>(
          "SELECT * FROM monitor_deliveries WHERE id=? AND generation=?",
        )
        .get(m.id, generation);
      if (!row) {
        if (!recent(m)) {
          s.db.run(
            "INSERT OR IGNORE INTO monitor_deliveries(id,generation,return_state) VALUES(?,?,'skipped')",
            [m.id, generation],
          );
          continue;
        }
        const link = await findLink(s, p, m, execute);
        if (link === undefined || !valid()) continue;
        row = s.db
          .query<
            Row,
            [number, string, string, string | null, string, string]
          >(`INSERT INTO monitor_deliveries(id,generation,pairing,channel,thread,revision)
          SELECT ?,?,id,?,?,? FROM pairing WHERE id=? ON CONFLICT DO NOTHING RETURNING *`)
          .get(
            m.id,
            generation,
            link?.channel ?? p.owner,
            link?.root ?? null,
            link?.revision ?? p.id,
            p.id,
          );
      }
      if (!row?.channel || row.return_state === delivery.gone || (row.retry_at ?? 0) > Date.now())
        continue;
      if (
        !row.thread &&
        (row.return_state !== null || !m.endedAt || m.state === monitorState.stopped)
      )
        continue;
      await deliver(s, p, client, m, row, generation, valid, ownerDm);
    } catch {
      /* One failed destination must not starve later monitors. */
    }
  }
}

export function monitorLoop(execute: Execute) {
  let running: Promise<void> | undefined;
  let next = 0;
  // A separate web client has its own request queue and owner DM cache.
  // Never start a second Socket Mode listener.
  let isolated: { source: Transport; client: Transport } | undefined;
  function run(s: Store, p: Pairing, source: Transport, connected: () => boolean) {
    if (running || Date.now() < next) return;
    next = Date.now() + 1000;
    running = Promise.resolve()
      .then(async () => {
        if (isolated?.source !== source) isolated = { source, client: await socket(p) };
        await pass(s, p, isolated.client, execute, connected);
      })
      .catch(() => undefined)
      .finally(() => {
        running = undefined;
      });
  }
  run.idle = async (limitMs: number) => {
    if (!running) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, limitMs);
    });
    await Promise.race([running, deadline]);
    clearTimeout(timer);
  };
  return run;
}
