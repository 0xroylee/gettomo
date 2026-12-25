import { ASSIGNMENT_FENCE, taskStatuses, type TurnReport } from "@gettomo/core";
import { BotRequestError, record, type api } from "./bot-api.ts";
import type { DiscordThread, Message, Pairing, Store } from "./state.ts";
import type { Transport } from "./socket.ts";

export async function prepareThread(
  s: Store,
  p: Pairing,
  t: DiscordThread,
  call: ReturnType<typeof api>,
  active: () => boolean,
) {
  const check = (data: unknown) => {
    const d = record(data);
    const metadata = record(d["thread_metadata"]);
    if (
      d["id"] !== t.root ||
      d["parent_id"] !== t.channel.slice(1) ||
      d["guild_id"] !== t.guild ||
      d["owner_id"] !== p.bot ||
      d["type"] !== 11 ||
      metadata["archived"] !== false ||
      metadata["locked"] !== false
    )
      throw new Error("Unexpected Discord task thread");
  };
  const read = () => call("channels/" + t.root).then(check);
  if (t.state === "blocked" || !active()) return false;
  try {
    try {
      await read();
    } catch (error) {
      if (t.state !== "pending" || !(error instanceof BotRequestError) || error.status !== 404)
        throw error;
      if (!active()) return false;
      try {
        check(
          await call("channels/" + t.channel.slice(1) + "/messages/" + t.root + "/threads", {
            name: "GetTomo task",
            auto_archive_duration: 1440,
          }),
        );
      } catch {
        // The create response may have been lost. A thread started from a message
        // has that message's ID, so recovery can verify the destination before use.
        if (!active()) return false;
        await read();
      }
    }
    if (!active()) return false;
    if (t.state === "pending") setThreadState(s, t, "ready");
    return true;
  } catch {
    if (active()) setThreadState(s, t, "blocked");
    return false;
  }
}

export async function verifyReadyDiscordThread(
  s: Store,
  p: Pairing,
  t: DiscordThread,
  call: ReturnType<typeof api>,
  active: () => boolean,
): Promise<"ok" | "blocked" | "error"> {
  if (t.state === "blocked" || !active()) return "blocked";
  if (t.state !== "ready") return "error";
  try {
    const d = record(await call("channels/" + t.root));
    const metadata = record(d["thread_metadata"]);
    const valid =
      d["id"] === t.root &&
      d["parent_id"] === t.channel.slice(1) &&
      d["guild_id"] === t.guild &&
      d["owner_id"] === p.bot &&
      d["type"] === 11 &&
      metadata["archived"] === false &&
      metadata["locked"] === false;
    if (!valid) {
      if (active()) setThreadState(s, t, "blocked");
      return "blocked";
    }
    return active() ? "ok" : "blocked";
  } catch (error) {
    if (error instanceof BotRequestError && (error.status === 403 || error.status === 404)) {
      if (active()) setThreadState(s, t, "blocked");
      return "blocked";
    }
    return "error";
  }
}

function setThreadState(s: Store, t: DiscordThread, state: "blocked" | "ready") {
  s.db.run("UPDATE discord_threads SET state=? WHERE root=? AND pairing=? AND revision=?", [
    state,
    t.root,
    t.pairing,
    t.revision,
  ]);
}

const stableId = (id: number) =>
  Number.isSafeInteger(id) && id > 0 ? String(id) : "(unreadable ID)";
const taskStatus = (status: TurnReport["task"]["status"]) =>
  taskStatuses.includes(status) ? status : "unreadable";

/** A public update is assembled from names, task IDs and fixed state labels only. */
export function teamUpdate(
  report: TurnReport,
  state: string,
  detailed: boolean,
  members: ReadonlySet<string>,
  label: string,
) {
  const name = (friend: string) => (members.has(friend) ? friend : "unresolved Friend");
  const taskLine = (task: TurnReport["task"]) =>
    "[" + name(task.friend) + "] #" + stableId(task.id) + " " + taskStatus(task.status);
  const lines = ["Lead " + taskLine(report.task)];
  if (detailed || state === "done" || state === "blocked") {
    for (const a of report.assignments) {
      const worker = "[" + name(a.member) + "]";
      const prerequisites = a.dependsOn?.map(name) ?? [];
      const handoff = prerequisites.length ? " · after " + prerequisites.join(", ") : "";
      const status = a.child
        ? taskLine(a.child.task)
        : worker + " " + (a.outcome === "waiting" ? "waiting" : "blocked");
      lines.push("Assignment " + stableId(a.ordinal) + " · " + status + handoff);
    }
    if (report.synthesis) lines.push("Final report " + taskLine(report.synthesis.task));
  }
  if (state === "attention") lines.push("Permission needed in " + label + ".");
  if (state === "blocked")
    lines.push("Team turn blocked. Inspect task #" + stableId(report.task.id) + " in GetTomo.");
  if (state === "done") lines.push("Team turn completed.");
  return lines.join("\n");
}

export function teamAnswer(report: TurnReport) {
  const task = report.synthesis?.task ?? (report.assignments.length ? undefined : report.task);
  return task?.status === "completed"
    ? (task.result?.split("```" + ASSIGNMENT_FENCE)[0]?.trim() ?? "")
    : "";
}

export async function threadUpdate(
  s: Store,
  p: Pairing,
  m: Message,
  t: DiscordThread,
  call: ReturnType<typeof api>,
  client: Pick<Transport, "post">,
  active: () => boolean,
  event: string,
  text: string,
  verifyCompleted?: () => Promise<boolean>,
) {
  if (!text || !active()) return;
  // Do not repeat a post after an ambiguous network outcome. The task itself
  // remains recoverable through its independently persisted runtime receipt.
  if (!s.db.run("INSERT OR IGNORE INTO discord_updates VALUES(?,?)", [m.stamp, event]).changes)
    return;
  try {
    await client.post("C" + t.root, text, active, undefined, {
      threadRoot: t.root,
      verify: async () => {
        const current = s.thread(t.root);
        return (
          !!current &&
          current.state === "ready" &&
          (await prepareThread(s, p, current, call, active)) &&
          (!verifyCompleted || (await verifyCompleted()))
        );
      },
    });
  } catch (error) {
    if (active()) setThreadState(s, t, "blocked");
    throw error;
  }
}
