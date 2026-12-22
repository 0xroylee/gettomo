import {
  AgentRuntime,
  type Blocker,
  dailyBriefing,
  briefingText,
  runtimeLabel,
} from "@gettomo/core";
import { Effect } from "effect";
import { acceptAction, approvalLoop } from "./approvals.ts";
import { existsSync } from "node:fs";
import { drain, receive, announceStall } from "./bridge.ts";
import { type Execute, socket } from "./config.ts";
import type { Transport } from "./socket.ts";
import { openStore, pathFor, type Store, type Pairing } from "./state.ts";

type NextEvent = (
  cursor: number,
  since: number,
) => { id: number; friend: string; task: number; kind: string } | null;

async function notify(s: Store, p: Pairing, client: Transport, next: NextEvent, label: string) {
  if (!p.notify) return;
  const event = next(p.cursor, p.since);
  if (!event) return;
  const claimed = s.db
    .query("UPDATE pairing SET cursor=? WHERE id=? AND notify=? AND since=? AND cursor=?")
    .run(event.id, p.id, p.notify, p.since, p.cursor);
  if (!claimed.changes) return;
  const turn = s.db
    .query<{ channel: string }, [string, number]>(
      "SELECT channel FROM messages WHERE pairing=? AND task=?",
    )
    .get(p.id, event.task);
  // Slack tasks announce their confirmed outcome in drain. A directory
  // transition can precede settlement and its action can change twice.
  if (turn && (event.kind !== "stalled" || turn.channel === p.notify)) return;
  if (
    event.kind === "stalled" &&
    s.db
      .query("SELECT 1 FROM notices WHERE pairing=? AND task=? AND channel=?")
      .get(p.id, event.task, p.notify)
  )
    return;
  const detail =
    event.kind === "stalled"
      ? "has no reported progress. Inspect the session in " + label
      : event.kind === "permission"
        ? "needs permission in " + label
        : event.kind === "idle"
          ? "is idle. Check the reply locally"
          : "needs attention in " + label;
  await client.post(p.notify, "[" + event.friend + "] #" + event.task + " " + detail + ".", () => {
    const now = s.current();
    return now?.id === p.id && now.notify === p.notify && now.since === p.since;
  });
}

const pad = (n: number) => String(n).padStart(2, "0");

// Use local calendar dates so a repeated hour cannot send twice. Claim before
// posting: after a lost acknowledgement we cannot safely repeat the DM.
export async function sendBriefing(
  s: Store,
  p: Pairing,
  client: Pick<Transport, "direct">,
  execute: Execute,
  stopped: () => boolean,
) {
  if (!p.briefing) return;
  const now = new Date();
  const day = [now.getFullYear(), pad(now.getMonth() + 1), pad(now.getDate())].join("-");
  if (
    (p.lastBriefing && p.lastBriefing >= day) ||
    pad(now.getHours()) + ":" + pad(now.getMinutes()) < p.briefing
  )
    return;
  const report = await execute(dailyBriefing).catch(() => null);
  if (!report || stopped() || s.current()?.id !== p.id) return;
  const claimed = s.db
    .query(`UPDATE pairing SET lastBriefing=? WHERE id=? AND owner=? AND briefing=?
    AND (lastBriefing IS NULL OR lastBriefing<?)`)
    .run(day, p.id, p.owner, p.briefing, day);
  if (claimed.changes) await client.direct(p.owner, briefingText(report));
}

export function startSlack(
  home: string,
  execute: Execute,
  next: NextEvent,
  blockers: () => readonly Blocker[] | null,
) {
  const approvals = approvalLoop(() => (stopped ? [] : blockers()));
  let store: Store | undefined;
  let client: Transport | undefined;
  let pairing: string | undefined;
  let stopped = false;
  let retry = 0;
  let current: Promise<void> | undefined;
  const disconnect = async () => {
    const old = client;
    client = undefined;
    pairing = undefined;
    await old?.disconnect().catch(() => undefined);
  };
  async function tick() {
    if (!store && (Date.now() < retry || !existsSync(pathFor(home)))) return;
    const s = (store ??= openStore(home));
    const p = s.current();
    if (pairing !== p?.id) await disconnect();
    if (!p || stopped || Date.now() < retry) return;
    try {
      if (!client) {
        const transport = await socket({ botToken: p.botToken, appToken: p.appToken });
        if (stopped) return;
        client = transport;
        pairing = p.id;
        const identity = await transport.identity();
        if (identity.team !== p.team || identity.bot !== p.bot)
          throw new Error("Unexpected Slack identity");
        if (stopped || s.current()?.id !== p.id) return;
        await transport.listen(
          (body) => {
            if (!stopped && client === transport) receive(s, p, body);
          },
          (body) => {
            if (!stopped && client === transport) acceptAction(s, p, body);
          },
        );
        s.db.run("UPDATE pairing SET problem=NULL WHERE id=?", [p.id]);
      }
      if (stopped || s.current()?.id !== p.id) return;
      if (Date.now() - p.heartbeat > 5000)
        s.db.run("UPDATE pairing SET heartbeat=? WHERE id=?", [Date.now(), p.id]);
      const label = runtimeLabel((await execute(AgentRuntime.use(Effect.succeed))).name);
      await approvals(s, p, client, execute);
      if (stopped || s.current()?.id !== p.id) return;
      await drain(s, p, client, execute);
      if (!stopped) {
        for (const alert of blockers() ?? []) {
          if (alert.kind === "stalled") await announceStall(s, p, client, execute, alert);
        }
      }
      if (!stopped) await notify(s, p, client, next, label);
      if (!stopped) await sendBriefing(s, p, client, execute, () => stopped);
    } catch {
      retry = Date.now() + 10000;
      s.db.run("UPDATE pairing SET heartbeat=0,problem=? WHERE id=?", [
        "Slack connection or delivery failed. Check tokens and channel membership.",
        p.id,
      ]);
      await disconnect();
    }
  }
  const timer = setInterval(() => {
    if (!current)
      current = tick()
        .catch(async () => {
          retry = Date.now() + 10000;
          await disconnect();
          store?.close();
          store = undefined;
        })
        .finally(() => {
          current = undefined;
        });
  }, 400);
  return async () => {
    stopped = true;
    clearInterval(timer);
    if (pairing) store?.db.run("UPDATE pairing SET heartbeat=0 WHERE id=?", [pairing]);
    await disconnect();
    await current;
    store?.close();
  };
}
