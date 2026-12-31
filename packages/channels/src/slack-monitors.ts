import {
  createMonitor,
  FriendsError,
  monitorCreator,
  monitorRecipe,
  monitorState,
  MonitorStore,
  type Monitor,
} from "@gettomo/core";
import type { Execute } from "./config.ts";
import type { Store, Pairing, Message } from "./state.ts";
import type { Transport } from "./socket.ts";
import { channelGone, notPosted } from "./bridge-checklist.ts";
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
}
const day = 86400000;
const recent = (m: Monitor) => !m.endedAt || Date.parse(m.endedAt) >= Date.now() - day;
const plain = (value: string) => value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ");
const summary = (m: Monitor) =>
  `#m${m.id} ${plain(m.title)} · ${m.state} · ${plain(m.lastText ?? "No result yet")}`;
const status = (m: Monitor) =>
  summary(m) +
  `\nEvery ${m.interval}s · deadline ${m.deadline}\nLast check ${m.lastCheckedAt ?? "pending"} · errors ${m.consecutiveErrors}`;
const list = (execute: Execute) => execute(MonitorStore.use((store) => store.list()));
const watchKey = (p: Pairing, channel: string, stamp: string) =>
  ["slack", p.id, channel, stamp].join(":");

async function listing(s: Store, execute: Execute) {
  const entries = (await list(execute))
    .filter((m): m is Monitor => "state" in m && recent(m))
    .toReversed();
  if (!entries.length) return "No monitors.";
  const lines: string[] = [];
  let remaining = 3450;
  for (const m of entries) {
    const row = s.db.query<Row, [number]>("SELECT * FROM monitor_deliveries WHERE id=?").get(m.id);
    const uncertain =
      row?.return_state === delivery.ambiguous || row?.return_state === delivery.gone;
    const line = summary(m) + (uncertain ? " (return unconfirmed)" : "");
    remaining -= escapeSlack(line).length + 1;
    if (remaining < 0) {
      lines.push(`${entries.length - lines.length} omitted.`);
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
    const [recipe = "", first, second, ...rest] = m.prompt.split(/\s+/);
    const field =
      recipe === monitorRecipe.run
        ? "run"
        : recipe === monitorRecipe.deployment
          ? "deployment"
          : "pr";
    if (recipe !== monitorRecipe.script && (rest.length || !second || !/^\d+$/.test(second)))
      return "Not started: expected OWNER/REPO and a positive integer.";
    await execute(
      createMonitor({
        recipe,
        args:
          recipe === monitorRecipe.script
            ? { name: first, args: second === undefined ? [] : [second, ...rest] }
            : { repo: first, [field]: Number(second) },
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
function findLink(s: Store, p: Pairing, m: Monitor) {
  if (m.creator === monitorCreator.chat) {
    const [, pairing, channel, stamp] = m.requestId.split(":");
    if (channel && stamp && pairing === p.id && m.requestId === watchKey(p, channel, stamp))
      return s.db
        .query<Link, [string, string, string, string]>(
          "SELECT channel,root,revision FROM messages WHERE pairing=? AND channel=? AND stamp=? AND command=?",
        )
        .get(p.id, channel, stamp, monitorCommand.watch);
  }
  if (m.task === null) return null;
  const link = s.db
    .query<Link, [string, number]>(
      "SELECT channel,CASE WHEN root LIKE 'native:%' THEN anchor ELSE root END AS root,revision FROM messages WHERE pairing=? AND task=? ORDER BY id LIMIT 1",
    )
    .get(p.id, m.task);
  // A leader can create the monitor before drain has saved its task on the queued message.
  if (
    !link &&
    s.db.query("SELECT 1 FROM messages WHERE pairing=? AND state='queued' LIMIT 1").get(p.id)
  )
    return undefined;
  return link;
}

const phase = { status: "status", result: "return" } as const;
type Phase = (typeof phase)[keyof typeof phase];
function slackReason(error: unknown) {
  const e = error as { code?: string; data?: { error?: string } } | null;
  return e?.code === "slack_webapi_platform_error" ? e.data?.error : undefined;
}
function gone(error: unknown) {
  return (
    channelGone(error) ||
    ["channel_not_found", "not_in_channel", "is_archived"].includes(slackReason(error) ?? "")
  );
}

async function deliver(
  s: Store,
  p: Pairing,
  client: Transport,
  m: Monitor,
  row: Row,
  valid: () => boolean,
) {
  const { channel, thread } = row;
  const shown = JSON.stringify([m.state, m.lastText, m.consecutiveErrors]);
  const markGone = () =>
    s.db.run(
      "UPDATE monitor_deliveries SET status_state='gone',return_state=coalesce(return_state,'gone') WHERE id=? AND pairing=?",
      [m.id, p.id],
    );
  async function post(kind: Phase) {
    const result = kind === phase.result;
    if (!valid() || !client.monitorText) return;
    if (
      !s.db.run(
        `UPDATE monitor_deliveries SET ${kind}_state='posting' WHERE id=? AND pairing=? AND ${kind}_state IS NULL`,
        [m.id, p.id],
      ).changes
    )
      return;
    let state: State = delivery.ambiguous;
    let stamp: string | undefined;
    try {
      const text = result ? summary(m) : status(m);
      try {
        stamp = await client.monitorText(
          channel,
          text,
          valid,
          thread ? { thread, broadcast: result } : {},
        );
      } catch (error) {
        if (!thread || slackReason(error) !== "thread_not_found") throw error;
        if (result) stamp = await client.monitorText(channel, text, valid, {});
        else state = delivery.gone;
      }
      if (stamp) state = delivery.sent;
    } catch (error) {
      if (gone(error)) {
        markGone();
        if (!result) return false;
        state = delivery.gone;
      } else if (
        notPosted(error) ||
        ["missing_scope", "invalid_auth", "no_permission", "token_revoked"].includes(
          slackReason(error) ?? "",
        )
      )
        state = null;
    }
    s.db.run(
      `UPDATE monitor_deliveries SET ${kind}_state=?,${kind}_stamp=?,shown=coalesce(?,shown) WHERE id=? AND pairing=? AND ${kind}_state='posting'`,
      [state, stamp ?? null, !result && stamp ? shown : null, m.id, p.id],
    );
    return true;
  }
  if (thread && row.status_state === null) {
    if (!(await post(phase.status))) return;
  } else if (
    thread &&
    row.status_state === delivery.sent &&
    row.status_stamp &&
    row.shown !== shown &&
    valid()
  ) {
    try {
      if (await client.monitorText?.(channel, status(m), valid, { stamp: row.status_stamp }))
        s.db.run("UPDATE monitor_deliveries SET shown=? WHERE id=? AND pairing=?", [
          shown,
          m.id,
          p.id,
        ]);
    } catch (error) {
      if (gone(error)) {
        markGone();
        return;
      }
      if (slackReason(error) === "message_not_found")
        s.db.run("UPDATE monitor_deliveries SET status_state='gone' WHERE id=? AND pairing=?", [
          m.id,
          p.id,
        ]);
    }
  }
  if (m.endedAt && m.state !== monitorState.stopped && row.return_state === null)
    await post(phase.result);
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
  if (!valid()) return;
  // The previous pass has finished or the bridge restarted. Never replay an unresolved claim.
  for (const kind of Object.values(phase))
    s.db.run(
      `UPDATE monitor_deliveries SET ${kind}_state='ambiguous' WHERE pairing=? AND ${kind}_state='posting'`,
      [p.id],
    );
  const entries = await list(execute);
  let dm: string | null | undefined;
  for (const [index, m] of entries.entries()) {
    // Yield between batches when the history includes many settled checks.
    if (index && index % 50 === 0) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    if (!("state" in m)) continue;
    if (!connected()) return;
    try {
      let row = s.db.query<Row, [number]>("SELECT * FROM monitor_deliveries WHERE id=?").get(m.id);
      if (!row) {
        if (!recent(m)) {
          s.db.run(
            "INSERT OR IGNORE INTO monitor_deliveries(id,return_state) VALUES(?,'skipped')",
            [m.id],
          );
          continue;
        }
        const link = findLink(s, p, m);
        if (link === undefined) continue;
        if (!link && dm === undefined) dm = await client.ownerDmChannel?.(p.owner);
        const channel = link?.channel ?? dm;
        if (!channel || !valid()) continue;
        row = s.db
          .query<
            Row,
            [number, string, string | null, string, string]
          >(`INSERT INTO monitor_deliveries(id,pairing,channel,thread,revision)
              SELECT ?,id,?,?,? FROM pairing WHERE id=? ON CONFLICT DO NOTHING RETURNING *`)
          .get(m.id, channel, link?.root ?? null, link?.revision ?? p.id, p.id);
      }
      if (!row || !row.channel || row.return_state === delivery.gone) continue;
      const target = row;
      const allowed = () => valid() && !!chatAccess(s, p, target.channel, target.revision);
      await deliver(s, p, client, m, row, allowed);
    } catch {
      /* A failed destination must not starve later monitors. */
    }
  }
}
export function monitorLoop(execute: Execute) {
  let busy = false,
    next = 0;
  return (s: Store, p: Pairing, client: Transport, connected: () => boolean) => {
    if (busy || Date.now() < next) return;
    busy = true;
    next = Date.now() + 1000;
    void Promise.resolve()
      .then(() => pass(s, p, client, execute, connected))
      .catch(() => undefined)
      .finally(() => {
        busy = false;
      });
  };
}
