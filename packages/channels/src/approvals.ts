import { AgentRuntime, decideTool, pendingTool, runtimeLabel, type Blocker } from "@gettomo/core";
import { Effect } from "effect";
import type { Execute } from "./config.ts";
import type { Transport } from "./socket.ts";
import type { Pairing, Store } from "./state.ts";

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

// Claim synchronously before acknowledging the socket. Only the daemon drains
// claims. A second click or redelivery can never change the first decision.
export function acceptAction(s: Store, p: Pairing, body: Record<string, unknown>) {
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
    message["user"] !== p.bot ||
    typeof channel !== "string" ||
    !channel.startsWith("D") ||
    container["type"] !== "message" ||
    container["channel_id"] !== channel ||
    typeof stamp !== "string" ||
    message["ts"] !== stamp ||
    typeof app !== "string" ||
    !Array.isArray(actions) ||
    actions.length !== 1 ||
    !enabled(s, p)
  )
    return;
  const action = record(actions[0]),
    token = action["value"],
    id = action["action_id"];
  if (
    action["type"] !== "button" ||
    typeof token !== "string" ||
    (id !== "friends_allow" && id !== "friends_deny")
  )
    return;
  s.db.run(
    `UPDATE cards SET state=? WHERE token=? AND pairing=? AND app=? AND channel=? AND stamp=?
    AND state='pending' AND expires>?`,
    [id === "friends_allow" ? "allow" : "deny", token, p.id, app, channel, stamp, Date.now()],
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
  const claimed = s.db
    .query("UPDATE cards SET state='acting' WHERE token=? AND state=?")
    .run(card.token, card.state);
  if (!claimed.changes) return;
  const authorized = () =>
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
      const tool = await execute(pendingTool(alert)).catch(() => null);
      if (!tool || !enabled(s, p) || !watch()?.some((a) => same(a, alert))) continue;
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
      s.db.run(
        "UPDATE cards SET channel=?,stamp=?,app=?,state='pending' WHERE token=? AND state='issuing'",
        [sent.channel, sent.stamp, sent.app, token],
      );
    }
  };
}
