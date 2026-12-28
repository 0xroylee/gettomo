import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dayMs } from "./work.ts";

type Day = { checks?: number; within?: boolean; delivered?: boolean; starts?: number };
export type CheckIn = { day?: string; offset?: number; checks?: number; within?: boolean };
export type Baseline = ReturnType<typeof openBaseline>;

// Dates arrive as Hong Kong calendar dates. No tracking unless the owner opts in.
export function openBaseline(dir: string) {
  const file = join(dir, "baseline.json");
  if (!existsSync(file)) return;
  try {
    const { start, days = {} }: { start: string; days?: Record<string, Day> } = JSON.parse(
      readFileSync(file, "utf8"),
    );
    const date = (index: number) =>
      new Date(Date.parse(start) + index * dayMs).toISOString().slice(0, 10);
    if (date(0) !== start || !days || typeof days !== "object" || Array.isArray(days)) return;
    const dates = Array.from({ length: 7 }, (_, i) => date(i));
    function update(day: string, change: Day) {
      if (!dates.includes(day)) return false;
      const next = file + "." + crypto.randomUUID();
      const entry = { ...days[day], ...change };
      if (change.checks !== undefined && change.within === undefined) delete entry.within;
      try {
        writeFileSync(next, JSON.stringify({ start, days: { ...days, [day]: entry } }), {
          mode: 0o600,
          flag: "wx",
        });
        renameSync(next, file);
        days[day] = entry;
        return true;
      } catch {
        console.error("Could not save the Team Manager baseline.");
        return false;
      }
    }
    function snapshot(today: string) {
      const elapsed = dates.filter((d) => d <= today);
      const entries = elapsed.map((d) => days[d] ?? {});
      const counts = entries.flatMap((d) => (d.checks === undefined ? [] : [d.checks]));
      const times = entries.filter((d) => d.within !== undefined);
      const average = counts.length
        ? (counts.reduce((a, b) => a + b, 0) / counts.length).toFixed(1)
        : undefined;
      const summary = [
        counts.length + "/7 days logged",
        ...(average ? [average + " manual checks/day"] : []),
        ...(times.length
          ? [times.filter((d) => d.within).length + "/" + times.length + " within 3 min"]
          : []),
      ].join(" · ");
      const results = [
        start + " – " + date(6) + " HKT",
        summary,
        entries.filter((d) => d.delivered).length +
          " scheduled reports confirmed · " +
          entries.reduce((n, d) => n + (d.starts ?? 0), 0) +
          " runs started",
        ...elapsed.map((day, i) => {
          const d = entries[i]!;
          return (
            day +
            "  ·  " +
            (d.checks === undefined
              ? "No entry"
              : d.checks +
                " manual checks" +
                (d.within === undefined ? "" : d.within ? " · Within 3 min" : " · Over 3 min"))
          );
        }),
        "Missing days are excluded from the average.",
      ].join("\n");
      return {
        summary,
        results,
        elapsed,
        today,
        active: today >= start && today <= date(7),
        ended: today > date(6),
      };
    }
    return {
      snapshot,
      delivery: (day: string) => update(day, { delivered: true }),
      started: (day: string) => update(day, { starts: (days[day]?.starts ?? 0) + 1 }),
      record: (today: string, { day, checks, within }: CheckIn) => {
        if (
          !day ||
          day > today ||
          today > date(7) ||
          checks === undefined ||
          !Number.isSafeInteger(checks) ||
          checks < 0 ||
          checks > 999
        )
          return false;
        return update(day, { checks, ...(within === undefined ? {} : { within }) });
      },
    };
  } catch {
    console.error("Could not read the Team Manager baseline.");
    return;
  }
}
