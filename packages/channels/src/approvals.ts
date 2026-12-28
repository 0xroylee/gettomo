import {
  AgentRuntime,
  decideTool,
  Ledger,
  pendingTools,
  runtimeLabel,
  type Blocker,
  type ToolPermission,
} from "@gettomo/core";
import { Effect } from "effect";
import { chatAccess, chatPairing } from "./chat-access.ts";
import type { Execute } from "./config.ts";
import { missingSlackMessage, type ApprovalCard, type Transport } from "./socket.ts";
import type { Message, Pairing, Store } from "./state.ts";
import { parseStopCustomId, STOP_ACTION_ID } from "./turn-ux.ts";

type Watch = () => readonly Blocker[] | null;
const approvalLifetime = 10 * 60_000;
const cardState = {
  pending: "pending",
  expired: "expired",
  revoked: "revoked",
  allow: "allow",
  deny: "deny",
  refresh: "refresh",
} as const;
type Card = {
  token: string;
  task: number;
  agent: string;
  host: string;
  fingerprint: string;
  request: string;
  expires: number;
  channel: string;
  stamp: string;
  app: string;
  state: "allow" | "deny" | "refresh";
};
const approvalCard = (
  alert: Blocker,
  tool: ToolPermission,
  label: string,
  count: number,
): ApprovalCard => ({
  title: `🟡 ${alert.friend} needs approval · Task #${alert.task}`,
  summary: tool.preview?.summary ?? `${alert.friend} requests ${tool.name}.`,
  impact: tool.preview?.impact
    ? "🔎 " + tool.preview.impact
    : `⚠️ This may run other commands or change local data. Check the exact operation in ${label}.`,
  context: `${count} pending · ${tool.name} · One request only · Expires in 10 minutes`,
});
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};
const enabled = (s: Store, p: Pairing) => {
  const now = s.current();
  return (
    now?.id === p.id &&
    now.approvals === 1 &&
    now.owner === p.owner &&
    now.team === p.team &&
    now.bot === p.bot
  );
};

export async function slackTaskStopCheck(
  s: Store,
  p: Pairing,
  execute: Execute,
  taskId: number,
): Promise<() => boolean> {
  if (s.taskStopped(p.id, taskId)) return () => true;
  const work = await execute(Ledger.use((l) => l.conversation(taskId))).catch(() => null);
  const task = work?.tasks.find((entry) => entry.id === taskId);
  const parent = task?.kind === "delegated" || task?.kind === "synthesis" ? task.parentId : null;
  return () => s.taskStopped(p.id, taskId) || (parent != null && s.taskStopped(p.id, parent));
}

// Claim synchronously before acknowledging the socket. Only the daemon drains
// claims. A second click or redelivery can never change the first decision.
export function acceptAction(
  s: Store,
  p: Pairing,
  body: Record<string, unknown>,
  client: Transport,
): boolean {
  const actions = body["actions"],
    container = record(body["container"]),
    message = record(body["message"]);
  const channel = record(body["channel"])["id"],
    stamp = container["message_ts"],
    app = body["api_app_id"];
  if (
    body["type"] !== "block_actions" ||
    record(body["team"])["id"] !== p.team ||
    record(body["user"])["id"] !== p.owner ||
    typeof channel !== "string" ||
    container["type"] !== "message" ||
    container["channel_id"] !== channel ||
    typeof stamp !== "string" ||
    message["ts"] !== stamp ||
    typeof app !== "string" ||
    !app ||
    !Array.isArray(actions) ||
    actions.length !== 1
  )
    return false;
  const action = record(actions[0]),
    token = action["value"],
    id = action["action_id"];
  if (action["type"] !== "button" || typeof token !== "string") return false;
  if (id === STOP_ACTION_ID) {
    const messageId = parseStopCustomId(token);
    if (
      s.network !== "slack" ||
      p.friend !== undefined ||
      !/^[CG][A-Z0-9]+$/.test(channel) ||
      messageId === null ||
      !chatPairing(s, p)
    )
      return false;
    const msgApp = message["app_id"] ?? record(message["bot_profile"])["app_id"];
    const fromThisBot =
      message["user"] === p.bot || (message["subtype"] === "bot_message" && msgApp === app);
    if (!fromThisBot) return false;
    return s.db
      .transaction(() => {
        const row = s.db
          .query<Message, [number, string, string]>(
            "SELECT * FROM messages WHERE id=? AND pairing=? AND channel=?",
          )
          .get(messageId, p.id, channel);
        if (
          !row ||
          (row.command !== null && row.command !== "channel-override") ||
          !["queued", "waiting", "attention"].includes(row.state) ||
          !chatAccess(s, p, channel, row.revision)
        )
          return false;
        return s.requestStop(p.id, channel, row, stamp, app, channel);
      })
      .immediate();
  }
  if (!channel.startsWith("D") || message["user"] !== p.bot || !enabled(s, p)) return false;
  const key = [token, p.id, app, channel, stamp, Date.now()];
  const identity = "token=? AND pairing=? AND app=? AND channel=? AND stamp=?";
  if (id === "friends_refresh")
    return (
      s.db.run(
        "UPDATE cards SET state='refresh' WHERE " +
          identity +
          " AND state='expired' AND expires<=?",
        key,
      ).changes > 0
    );
  const pending = identity + " AND state='pending' AND expires>?";
  if (id === "friends_details") {
    const trigger = body["trigger_id"],
      text = message["text"];
    if (
      typeof trigger === "string" &&
      trigger &&
      typeof text === "string" &&
      text &&
      s.db.query("SELECT 1 FROM cards WHERE " + pending).get(...key)
    ) {
      // Slack supplies the original bot message. Reuse its argument-free fallback
      // without consuming a decision or waiting for the modal before ACK.
      void client.approvalDetails(trigger, text).catch(() => undefined);
    }
    return false;
  }
  if (id !== "friends_allow" && id !== "friends_deny") return false;
  return (
    s.db.run("UPDATE cards SET state=? WHERE " + pending, [
      id === "friends_allow" ? "allow" : "deny",
      ...key,
    ]).changes > 0
  );
}

const same = (a: Blocker, b: Pick<Card, "host" | "agent" | "task">) =>
  a.kind === "permission" && a.task === b.task && a.host === b.host && a.agent === b.agent;

// Only an acknowledged card with a still-valid first request covers its queue.
// Never disclose other requests or the Slack action token to a plugin.
export async function coveredRequests(
  s: Store,
  p: Pairing,
  execute: Execute,
  watch: Watch,
  target: Pick<Card, "host" | "agent" | "task">,
  requests: string[],
) {
  const alert = watch()?.find((a) => same(a, target));
  if (!alert || !enabled(s, p)) return [];
  const stopped = await slackTaskStopCheck(s, p, execute, target.task);
  const tools = await execute(pendingTools(alert)).catch(() => null);
  if (!tools?.length || stopped() || !enabled(s, p) || !watch()?.some((a) => same(a, target)))
    return [];
  const rows = s.db
    .query<
      Pick<Card, "request" | "fingerprint" | "expires"> & { state: string },
      [string, string, string, number]
    >(
      "SELECT request,fingerprint,state,expires FROM cards WHERE pairing=? AND host=? AND agent=? AND task=?",
    )
    .all(p.id, target.host, target.agent, target.task);
  const active = rows.find(
    (r) =>
      ((r.state === "pending" && r.expires > Date.now()) || r.state === "expired") &&
      tools.some((t) => t.id === r.request && t.fingerprint === r.fingerprint),
  );
  if (!active) return [];
  return requests.filter(
    (id) => tools.some((t) => t.id === id) && !rows.some((r) => r.request === id && r !== active),
  );
}

async function apply(
  s: Store,
  p: Pairing,
  client: Transport,
  execute: Execute,
  watch: Watch,
  card: Card,
) {
  const isStopped = await slackTaskStopCheck(s, p, execute, card.task);
  if (isStopped()) {
    const revoked = s.db
      .query("UPDATE cards SET state='revoked' WHERE token=? AND state=?")
      .run(card.token, card.state);
    if (revoked.changes && enabled(s, p) && card.channel && card.stamp)
      await client
        .resolveCard(
          card.channel,
          card.stamp,
          "Task #" + card.task + " · Stopped from Slack thread.",
        )
        .catch(() => undefined);
    return;
  }
  const alert = watch()?.find((a) => same(a, card));
  const label = runtimeLabel(
    (await execute(AgentRuntime.use(Effect.succeed)).catch(() => ({ name: "" }))).name,
  );
  if (card.state === "refresh") {
    const dm = await client.ownerDmState?.(p.owner, card.channel);
    const tools =
      alert && dm === "match" ? await execute(pendingTools(alert)).catch(() => undefined) : null;
    if (!enabled(s, p)) return;
    if (dm === "error" || tools === undefined || watch() === null) {
      s.db.run("UPDATE cards SET state='expired' WHERE token=? AND state='refresh'", [card.token]);
      return;
    }
    const tool = tools?.find((item) => item.id === card.request);
    if (
      !alert ||
      !tools ||
      !tool ||
      tool.fingerprint !== card.fingerprint ||
      isStopped() ||
      !watch()?.some((a) => same(a, card))
    ) {
      const closed = s.db.run("UPDATE cards SET state='closed' WHERE token=? AND state='refresh'", [
        card.token,
      ]);
      if (closed.changes && dm === "match")
        await client
          .resolveCard(
            card.channel,
            card.stamp,
            `Task #${card.task} · Request expired or changed. Check ${label}.`,
          )
          .catch(() => undefined);
      return;
    }
    // Rotate the token before exposing buttons. An old Allow must stay invalid
    // even when the same Slack message becomes actionable again.
    const token = crypto.randomUUID();
    const renewed = s.db.run(
      "UPDATE cards SET state='pending',token=?,expires=? WHERE token=? AND state='refresh'",
      [token, Date.now() + approvalLifetime, card.token],
    );
    if (!renewed.changes) return;
    try {
      await client.renewCard(
        card.channel,
        card.stamp,
        token,
        approvalCard(alert, tool, label, tools.length),
      );
    } catch (error) {
      // Leave the old refresh button usable on a failed edit. Never undo a
      // decision or revocation that raced with the Slack response.
      s.db.run("UPDATE cards SET state=?,token=?,expires=? WHERE token=? AND state='pending'", [
        missingSlackMessage(error) ? cardState.revoked : cardState.expired,
        card.token,
        card.expires,
        token,
      ]);
    }
    return;
  }
  const claimed = s.db
    .query("UPDATE cards SET state='acting' WHERE token=? AND state=?")
    .run(card.token, card.state);
  if (!claimed.changes) return;
  const authorized = () =>
    !isStopped() &&
    enabled(s, p) &&
    card.expires > Date.now() &&
    !!watch()?.some((a) => same(a, card)) &&
    !!s.db.query("SELECT 1 FROM cards WHERE token=? AND state='acting'").get(card.token);
  let status = "Request expired or changed. Check " + label + ".";
  let sent = false;
  try {
    if (
      alert &&
      authorized() &&
      (await execute(
        decideTool(alert, { fingerprint: card.fingerprint, behavior: card.state, authorized }),
      ))
    ) {
      sent = true;
      status =
        (card.state === "allow" ? "Approval" : "Denial") +
        " sent. Confirm the outcome in " +
        label +
        ".";
    }
  } catch {
    status = "Decision unconfirmed. Check " + label + " before trying again.";
  }
  // An interrupted RPC is ambiguous. Never repeat it after a crash.
  s.db.run("UPDATE cards SET state='closed' WHERE token=? AND state='acting'", [card.token]);
  if (
    sent &&
    alert &&
    enabled(s, p) &&
    !isStopped() &&
    (await showNext(s, p, client, execute, watch, alert, label, card))
  )
    return;
  if (enabled(s, p))
    await client
      .resolveCard(card.channel, card.stamp, "Task #" + card.task + " · " + status)
      .catch(() => undefined);
}

// A request can replace another between scans without changing the count.
// A runtime reordering the same requests should not cause a Slack edit.
const queueKey = (queue: readonly ToolPermission[]) =>
  queue
    .map((item) => item.fingerprint)
    .toSorted()
    .join(",");

async function showNext(
  s: Store,
  p: Pairing,
  client: Transport,
  execute: Execute,
  watch: Watch,
  alert: Blocker,
  label: string,
  previous?: Card,
  queues?: Map<string, string>,
) {
  const isStopped = await slackTaskStopCheck(s, p, execute, alert.task);
  if (isStopped()) return false;
  const tools = await execute(pendingTools(alert)).catch(() => null);
  if (!tools?.length || isStopped() || !enabled(s, p) || !watch()?.some((a) => same(a, alert)))
    return false;

  // Keep the displayed request pinned even if Paseo changes the order.
  // A just-answered request can linger in a snapshot until the next scan.
  const history = new Map(
    s.db
      .query<Omit<Card, "state"> & { state: string }, [string, number]>(
        "SELECT * FROM cards WHERE pairing=? AND task=?",
      )
      .all(p.id, alert.task)
      .map((row) => [row.request, row]),
  );
  // Only an actionable card or a decision waiting to be drained owns the
  // queue. Never reissue an attempted ID, including an interrupted post.
  const queue = tools.filter((item) => {
    const prior = history.get(item.id);
    if (!prior) return true;
    return (
      prior.fingerprint === item.fingerprint &&
      (prior.state === cardState.pending ||
        prior.state === cardState.expired ||
        prior.state === cardState.allow ||
        prior.state === cardState.deny ||
        prior.state === cardState.refresh)
    );
  });
  const pinned = queue.find((item) => {
    const state = history.get(item.id)?.state;
    return state === cardState.pending || state === cardState.expired;
  });
  if (pinned && queues) {
    const current = history.get(pinned.id)!;
    const before = queues.get(current.token);
    const key = queueKey(queue);
    const expired = current.state === cardState.expired;
    if (
      before !== key &&
      (expired
        ? queue.length > 1
        : (before !== undefined || queue.length > 1) && current.expires > Date.now())
    ) {
      try {
        if (expired) {
          // A deletion event may have been missed during a restart. Check the
          // old refresh button still exists before letting it own new work.
          await client.expireCard(
            current.channel,
            current.stamp,
            current.token,
            current.task,
            queue.length,
          );
        } else {
          const minutes = Math.ceil((current.expires - Date.now()) / 60000);
          await client.renewCard(current.channel, current.stamp, current.token, {
            ...approvalCard(alert, pinned, label, queue.length),
            context: `${queue.length} pending · ${pinned.name} · One request only · ${minutes} min left`,
          });
        }
      } catch (error) {
        if (missingSlackMessage(error))
          s.db.run("UPDATE cards SET state='revoked' WHERE token=? AND state=?", [
            current.token,
            current.state,
          ]);
        else return false;
      }
    }
    queues.set(current.token, key);
    return false;
  }
  const tool = queue[0];
  if (!tool || queue.some((item) => history.has(item.id))) return false;
  const token = crypto.randomUUID();
  const inserted = s.db
    .query(`INSERT INTO cards(token,pairing,host,agent,task,request,fingerprint,expires,state)
          VALUES(?,?,?,?,?,?,?,?,'issuing') ON CONFLICT(pairing,task,request) DO NOTHING`)
    .run(
      token,
      p.id,
      alert.host,
      alert.agent,
      alert.task,
      tool.id,
      tool.fingerprint,
      Date.now() + approvalLifetime,
    );
  if (!inserted.changes) return false;

  const payload = approvalCard(alert, tool, label, queue.length);
  if (previous) {
    const sent = previous.state === "allow" ? "Approval sent" : "Denial sent";
    try {
      await client.renewCard(previous.channel, previous.stamp, token, {
        ...payload,
        context: sent + " · " + payload.context,
      });
    } catch (error) {
      // The original decision is final. Expire the unseen next card so the
      // normal expiry pass offers a fresh review on this same message.
      s.db.run(
        "UPDATE cards SET channel=?,stamp=?,app=?,expires=?,state=? WHERE token=? AND state='issuing'",
        [
          previous.channel,
          previous.stamp,
          previous.app,
          Date.now(),
          missingSlackMessage(error) ? cardState.revoked : cardState.pending,
          token,
        ],
      );
      return true;
    }
  }
  const sent = previous ?? (await client.card(p.owner, token, payload).catch(() => null));
  if (!sent) {
    s.db.run("UPDATE cards SET state='revoked' WHERE token=? AND state='issuing'", [token]);
    return false;
  }
  queues?.set(token, queueKey(queue));
  if (isStopped()) {
    s.db.run(
      "UPDATE cards SET channel=?,stamp=?,app=?,state='revoked' WHERE token=? AND state='issuing'",
      [sent.channel, sent.stamp, sent.app, token],
    );
    await client
      .resolveCard(
        sent.channel,
        sent.stamp,
        "Task #" + alert.task + " · Stopped from Slack thread.",
      )
      .catch(() => undefined);
    return false;
  }
  s.db.run(
    "UPDATE cards SET channel=?,stamp=?,app=?,state='pending' WHERE token=? AND state='issuing'",
    [sent.channel, sent.stamp, sent.app, token],
  );
  return true;
}

export function approvalLoop(watch: Watch) {
  let nextScan = 0;
  let retryExpiry: string | undefined;
  const queues = new Map<string, string>();
  return async (s: Store, p: Pairing, client: Transport, execute: Execute) => {
    if (!enabled(s, p)) return;
    const clicked = s.db
      .query<Card, [string]>(
        "SELECT * FROM cards WHERE pairing=? AND state IN ('allow','deny','refresh') ORDER BY state='refresh' LIMIT 1",
      )
      .get(p.id);
    if (
      clicked &&
      (clicked.state === "refresh" || clicked.expires > Date.now()) &&
      watch() === null
    )
      return;
    if (clicked) return apply(s, p, client, execute, watch, clicked);
    if (Date.now() < nextScan) return;
    nextScan = Date.now() + 2000;
    const label = runtimeLabel(
      (await execute(AgentRuntime.use(Effect.succeed)).catch(() => ({ name: "" }))).name,
    );
    if (queues.size > 256) queues.clear();
    const expired = s.db
      .query<Card, [string, number]>(
        "SELECT * FROM cards WHERE pairing=? AND state='pending' AND expires<=? ORDER BY expires,token LIMIT 1",
      )
      .get(p.id, Date.now());
    if (expired) {
      // Only an acknowledged edit can offer refresh. Give a transient
      // failure one more scan, without interrupting the rest of the bridge.
      const outcome = await client
        .expireCard(expired.channel, expired.stamp, expired.token, expired.task)
        .then(
          () => cardState.expired,
          (error: unknown) =>
            missingSlackMessage(error) || retryExpiry === expired.token
              ? cardState.revoked
              : undefined,
        );
      retryExpiry = outcome ? undefined : expired.token;
      if (outcome)
        s.db.run("UPDATE cards SET state=? WHERE token=? AND state='pending'", [
          outcome,
          expired.token,
        ]);
    }
    for (const alert of watch() ?? []) {
      if (alert.kind !== "permission") continue;
      await showNext(s, p, client, execute, watch, alert, label, undefined, queues);
    }
  };
}
