import {
  AgentRuntime,
  decideTool,
  Ledger,
  pendingTool,
  runtimeLabel,
  type Blocker,
} from "@gettomo/core";
import { Effect } from "effect";
import { chatAccess, chatPairing } from "./chat-access.ts";
import type { Execute } from "./config.ts";
import type { Transport } from "./socket.ts";
import type { Message, Pairing, Store } from "./state.ts";

type Watch = () => readonly Blocker[] | null;
type Card = {
  token: string;
  task: number;
  agent: string;
  host: string;
  fingerprint: string;
  expires: number;
  channel: string;
  stamp: string;
  state: "allow" | "deny";
};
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
  if (s.slackTaskStopped(p.id, taskId)) return () => true;
  const work = await execute(Ledger.use((l) => l.conversation(taskId))).catch(() => null);
  const task = work?.tasks.find((entry) => entry.id === taskId);
  const parent = task?.kind === "delegated" || task?.kind === "synthesis" ? task.parentId : null;
  return () =>
    s.slackTaskStopped(p.id, taskId) || (parent != null && s.slackTaskStopped(p.id, parent));
}

// Claim synchronously before acknowledging the socket. Only the daemon drains
// claims. A second click or redelivery can never change the first decision.
export function acceptAction(s: Store, p: Pairing, body: Record<string, unknown>): boolean {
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
  if (id === "friends_stop") {
    if (
      s.network !== "slack" ||
      p.friend !== undefined ||
      !/^[CG][A-Z0-9]+$/.test(channel) ||
      !/^[1-9]\d*$/.test(token) ||
      !chatPairing(s, p)
    )
      return false;
    const msgApp = message["app_id"] ?? record(message["bot_profile"])["app_id"];
    const fromThisBot =
      message["user"] === p.bot || (message["subtype"] === "bot_message" && msgApp === app);
    if (!fromThisBot) return false;
    const messageId = Number(token);
    if (!Number.isSafeInteger(messageId)) return false;
    return s.db
      .transaction(() => {
        const row = s.db
          .query<Message, [number, string, string]>(
            "SELECT * FROM messages WHERE id=? AND pairing=? AND channel=?",
          )
          .get(messageId, p.id, channel);
        if (
          !row ||
          row.command !== null ||
          !["queued", "waiting", "attention"].includes(row.state) ||
          !chatAccess(s, p, channel, row.revision)
        )
          return false;
        const turn = s.slackTurn(messageId);
        if (
          !turn ||
          turn.card_state !== "active" ||
          turn.card_stamp !== stamp ||
          turn.card_app !== app ||
          turn.stop_requested !== 0 ||
          turn.final_state !== null
        )
          return false;
        s.db.run("UPDATE slack_turns SET stop_requested=1 WHERE message=? AND stop_requested=0", [
          messageId,
        ]);
        s.db.run("UPDATE messages SET due=0 WHERE id=? AND pairing=?", [messageId, p.id]);
        s.db.run(
          `WITH RECURSIVE followups(id) AS (
            SELECT id FROM messages WHERE previous=? AND pairing=? AND channel=? AND root=? AND revision=? AND state='queued'
            UNION ALL
            SELECT m.id FROM messages m JOIN followups f ON m.previous=f.id AND m.id>f.id
            WHERE m.pairing=? AND m.channel=? AND m.root=? AND m.revision=? AND m.state='queued'
          )
          UPDATE messages SET state='stopped',prompt='' WHERE id IN (SELECT id FROM followups)`,
          [messageId, p.id, channel, row.root, row.revision, p.id, channel, row.root, row.revision],
        );
        return true;
      })
      .immediate();
  }
  if (
    !channel.startsWith("D") ||
    message["user"] !== p.bot ||
    !enabled(s, p) ||
    (id !== "friends_allow" && id !== "friends_deny")
  )
    return false;
  return (
    s.db.run(
      `UPDATE cards SET state=? WHERE token=? AND pairing=? AND app=? AND channel=? AND stamp=?
    AND state='pending' AND expires>?`,
      [id === "friends_allow" ? "allow" : "deny", token, p.id, app, channel, stamp, Date.now()],
    ).changes > 0
  );
}

const same = (a: Blocker, b: Pick<Card, "host" | "agent" | "task">) =>
  a.kind === "permission" && a.task === b.task && a.host === b.host && a.agent === b.agent;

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
  const alert = watch()?.find((a) => same(a, card));
  const label = runtimeLabel(
    (await execute(AgentRuntime.use(Effect.succeed)).catch(() => ({ name: "" }))).name,
  );
  let status = "Request expired or changed. Check " + label + ".";
  try {
    if (
      alert &&
      authorized() &&
      (await execute(
        decideTool(alert, { fingerprint: card.fingerprint, behavior: card.state, authorized }),
      ))
    )
      status =
        (card.state === "allow" ? "Approval" : "Denial") +
        " sent. Confirm the outcome in " +
        label +
        ".";
  } catch {
    status = "Decision unconfirmed. Check " + label + " before trying again.";
  }
  // An interrupted RPC is ambiguous. Never repeat it after a crash.
  s.db.run("UPDATE cards SET state='closed' WHERE token=? AND state='acting'", [card.token]);
  if (enabled(s, p))
    await client.resolveCard(card.channel, card.stamp, "Task #" + card.task + " · " + status);
}

export function approvalLoop(watch: Watch) {
  let nextScan = 0;
  return async (s: Store, p: Pairing, client: Transport, execute: Execute) => {
    if (!enabled(s, p)) return;
    const clicked = s.db
      .query<Card, [string]>(
        "SELECT * FROM cards WHERE pairing=? AND state IN ('allow','deny') LIMIT 1",
      )
      .get(p.id);
    if (clicked && clicked.expires > Date.now() && watch() === null) return;
    if (clicked) return apply(s, p, client, execute, watch, clicked);
    if (Date.now() < nextScan) return;
    nextScan = Date.now() + 2000;
    const label = runtimeLabel(
      (await execute(AgentRuntime.use(Effect.succeed)).catch(() => ({ name: "" }))).name,
    );
    const expired = s.db
      .query<Card, [string, number]>(
        "UPDATE cards SET state='expired' WHERE token=(SELECT token FROM cards WHERE pairing=? AND state='pending' AND expires<=? LIMIT 1) RETURNING *",
      )
      .get(p.id, Date.now());
    if (expired)
      await client.resolveCard(
        expired.channel,
        expired.stamp,
        "Task #" + expired.task + " · Expired. Answer in " + label + ".",
      );
    for (const alert of watch() ?? []) {
      if (alert.kind !== "permission") continue;
      const isStopped = await slackTaskStopCheck(s, p, execute, alert.task);
      if (isStopped()) continue;
      const tool = await execute(pendingTool(alert)).catch(() => null);
      if (!tool || isStopped() || !enabled(s, p) || !watch()?.some((a) => same(a, alert))) continue;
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
          Date.now() + 600000,
        );
      if (!inserted.changes) continue;
      const text =
        "[" +
        alert.friend +
        "] Task #" +
        alert.task +
        " requests " +
        tool.name +
        ". Review the exact operation in " +
        label +
        ". Buttons expire in 10 minutes.";
      const sent = await client.card(p.owner, token, text);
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
        continue;
      }
      s.db.run(
        "UPDATE cards SET channel=?,stamp=?,app=?,state='pending' WHERE token=? AND state='issuing'",
        [sent.channel, sent.stamp, sent.app, token],
      );
    }
  };
}
