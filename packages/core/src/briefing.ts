import { Effect } from "effect";
import { nameProblem, type Task } from "./model.ts";
import { HostEnv, Ledger } from "./ports.ts";

type Entry = Pick<Task, "id" | "friend" | "status" | "parentId">;
export interface Briefing {
  asOf: string;
  completed: Entry[];
  failed: Entry[];
  open: Entry[];
  unreadable: number[];
}

// Use recorded turn outcomes, even when Paseo is offline. A lead and its
// workers are distinct turns. Completing a lead does not settle its workers.
export const dailyBriefing = Effect.gen(function* () {
  const asOf = (yield* HostEnv).now();
  const now = Date.parse(asOf);
  const result: Briefing = { asOf, completed: [], failed: [], open: [], unreadable: [] };
  const entries = yield* (yield* Ledger).listTasks();
  for (const row of entries.toReversed()) {
    if (row._tag === "UnreadableTask") {
      result.unreadable.push(row.id);
      continue;
    }
    const { id, friend, status, parentId, updatedAt } = row.task;
    const age = now - Date.parse(updatedAt);
    if (nameProblem("friend", friend) || !Number.isFinite(age)) {
      result.unreadable.push(id);
      continue;
    }
    const entry = { id, friend, status, parentId };
    if (status === "completed" || status === "failed") {
      if (age >= 0 && age < 86400000) result[status].push(entry);
    } else result.open.push(entry);
  }
  return result;
});

const section = (title: string, entries: Entry[]) => {
  const rows = entries
    .slice(0, 6)
    .map(
      (t) =>
        "#" +
        t.id +
        " [" +
        t.friend +
        "]" +
        (title === "Open" ? " " + t.status : "") +
        (t.parentId ? " (from #" + t.parentId + ")" : ""),
    );
  if (entries.length > rows.length) rows.push("+" + (entries.length - rows.length) + " more");
  return title + " (" + entries.length + ")" + (rows.length ? " · " + rows.join(", ") : "");
};

export function briefingText(data: Briefing) {
  return [
    "Friends daily briefing · recorded turns",
    section("Open", data.open),
    "Last 24 hours",
    section("Completed", data.completed),
    section("Failed", data.failed),
    ...(data.unreadable.length
      ? ["Unreadable records: " + data.unreadable.length + ". Check locally."]
      : []),
  ].join("\n");
}
