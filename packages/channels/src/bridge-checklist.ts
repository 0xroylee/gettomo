import { chatName, chatRole, stripAssignmentBlocks, type TurnReport } from "@gettomo/core";
import { createHash } from "node:crypto";
import { formatChat } from "./format.ts";
import type { Execute } from "./config.ts";
import type { Transport } from "./socket.ts";
import type { Message, Pairing, Store } from "./state.ts";
import {
  BotRequestError,
  DeliveryPrecheckError,
  inspectDiscordChannel,
  inspectDiscordThread,
  type api,
} from "./bot-api.ts";
import { verifyReadyDiscordThread } from "./discord-turn.ts";
import { renderChecklist } from "./turn-ux.ts";
import { active } from "./bridge-ingress.ts";

export type LiveStatuses = Map<string, { channel: string; stamp: string; text: string }>;

export function replyFooter({ task }: TurnReport) {
  return [
    chatName(task.friend),
    ...(task.target.startsWith("@") ? [task.target] : []),
    "task #" + task.id + ", reply to continue",
  ].join(" · ");
}

export async function dmStatus(
  report: TurnReport,
  state: string,
  label: string,
  execute: Execute,
  separateFooter = false,
) {
  const { task } = report;
  const name = chatName(task.friend);
  const role = await execute(chatRole(task.friend, task.target)).catch(() => "teammate");
  if (state === "done") {
    const primary = report.synthesis?.task ?? task;
    const results = report.synthesis
      ? [primary]
      : [primary, ...report.assignments.flatMap((a) => (a.child ? [a.child.task] : []))];
    const answer = results
      .map((t) => (t.result ? stripAssignmentBlocks(t.result) : ""))
      .filter(Boolean)
      .join("\n\n");
    return separateFooter ? answer : [answer, replyFooter(report)].filter(Boolean).join("\n\n");
  }
  if (state === "blocked")
    return (
      name +
      " needs attention in GetTomo · task #" +
      task.id +
      " (" +
      (task.status === "completed" ? "blocked" : task.status) +
      ")"
    );
  const assignments = report.assignments.flatMap((a) =>
    a.child
      ? [chatName(a.child.task.friend) + " (#" + a.child.task.id + " " + a.child.task.status + ")"]
      : [],
  );
  const progress =
    state === "attention"
      ? "needs permission in " + label
      : assignments.length
        ? "assigned " + assignments.join(", ")
        : "is looking into this";
  return name + ", " + role + ", " + progress + " · task #" + task.id;
}

export function renderSlackChecklist(
  report: TurnReport,
  state: string,
  members: ReadonlySet<string>,
  label: string,
  approvalsEnabled: boolean,
): string {
  return renderChecklist(report, state, members, label, {
    approvalsEnabled,
    detailed: true,
    network: "slack",
  });
}

/** Platform answered and refused the request before posting, so no message was delivered. */
export const notPosted = (error: unknown) => {
  if (error instanceof DeliveryPrecheckError) return error.kind === "transient";
  if (error instanceof BotRequestError) return error.status === 429;
  const detail = error as { code?: unknown; data?: { error?: unknown } } | null;
  if (detail?.code === "slack_webapi_rate_limited_error") return true;
  // A server error can arrive after Slack accepted the message.
  if (detail?.code !== "slack_webapi_platform_error") return false;
  const reason = detail.data?.error;
  return reason === "channel_not_found" || reason === "not_in_channel" || reason === "ratelimited";
};

export const channelGone = (error: unknown) =>
  (error instanceof DeliveryPrecheckError && error.kind === "blocked") ||
  (error instanceof Error && error.message === "Channel no longer private to workspace") ||
  (error instanceof BotRequestError && (error.status === 403 || error.status === 404));

export async function updateChecklist(
  s: Store,
  p: Pairing,
  m: Message,
  client: Pick<Transport, "edit">,
  text: string,
  showStop: boolean,
  digest: string,
  canEdit: () => boolean,
  fallbackChannel = m.channel,
) {
  const turn = s.turn(m.id);
  if (
    turn?.card_state !== "active" ||
    !turn.card_stamp ||
    (s.network === "slack" && turn.card_channel != null && turn.card_channel !== m.channel)
  )
    return;
  const cardChannel =
    turn.card_channel ??
    (m.discord_thread === 1
      ? "C" + m.root
      : m.discord_chat
        ? "C" + m.discord_chat
        : fallbackChannel);
  const authorized = () => canEdit() && (!showStop || s.turn(m.id)?.stop_requested === 0);
  let updated = false;
  try {
    if (authorized())
      updated =
        (await client.edit?.(
          cardChannel,
          turn.card_stamp,
          text,
          authorized,
          true,
          showStop ? m.id : null,
        )) === true;
  } catch (error) {
    const reason = (error as { data?: { error?: unknown } } | null)?.data?.error;
    if (
      showStop ||
      s.network !== "slack" ||
      ![
        "message_not_found",
        "cant_update_message",
        "missing_scope",
        "channel_not_found",
        "not_in_channel",
      ].includes(String(reason))
    )
      return;
  }
  if (updated || !showStop)
    s.db.run("UPDATE chat_turns SET card_state=?,card_digest=?,card_updated=? WHERE message=?", [
      showStop ? "active" : "final",
      digest,
      Date.now(),
      m.id,
    ]);
}

export async function retryChecklist(
  s: Store,
  p: Pairing,
  client: Pick<Transport, "edit">,
  discord?: ReturnType<typeof api>,
) {
  if (!client.edit) return;
  const m = s.db
    .query<Message, [string, number]>(`SELECT m.* FROM chat_turns t
    JOIN messages m ON m.id=t.message
    WHERE m.pairing=? AND m.due<=? AND m.state IN ('done','blocked','stopped')
    AND t.card_state='active' ORDER BY m.due,m.id LIMIT 1`)
    .get(p.id, Date.now());
  if (!m) return;
  const text = formatChat(
    (m.state === "done"
      ? "✓ Completed."
      : m.state === "blocked"
        ? "⚠ Blocked."
        : "⏹ Stopped by owner.") +
      (m.task ? " View details with gettomo task " + m.task + "." : ""),
    s.network,
  );
  s.db.run("UPDATE messages SET due=? WHERE id=? AND pairing=?", [Date.now() + 2000, m.id, p.id]);
  if (s.network === "discord" && discord && m.discord_thread === 1) {
    const thread = s.thread(m.root);
    if (!thread || thread.state !== "ready") {
      s.db.run("UPDATE chat_turns SET card_state='final' WHERE message=?", [m.id]);
      return;
    }
    const threadCheck = await verifyReadyDiscordThread(
      s,
      p,
      thread,
      discord,
      () => s.discordRoute(p, m).state === "active",
    );
    if (threadCheck === "error") return;
    if (threadCheck === "blocked") {
      s.db.run("UPDATE chat_turns SET card_state='final' WHERE message=?", [m.id]);
      return;
    }
  } else if (s.network === "discord" && discord && m.discord_chat) {
    const threadState = await inspectDiscordThread(
      discord,
      m.discord_chat,
      m.discord_guild ?? undefined,
    );
    if (threadState.state === "error") return;
    if (threadState.state !== "thread" || threadState.parentId !== m.channel.slice(1)) {
      s.db.run("UPDATE chat_turns SET card_state='final' WHERE message=?", [m.id]);
      return;
    }
    const parentState = await inspectDiscordChannel(
      discord,
      threadState.parentId,
      m.discord_guild ?? undefined,
    );
    if (parentState === "error") return;
    if (parentState !== "text") {
      s.db.run("UPDATE chat_turns SET card_state='final' WHERE message=?", [m.id]);
      return;
    }
  }
  const digest = createHash("sha256")
    .update(text + "|0")
    .digest("hex");
  const canEdit = () =>
    s.network === "discord" ? s.discordRoute(p, m).state === "active" : active(s, p, m);
  await updateChecklist(s, p, m, client, text, false, digest, canEdit);
}
