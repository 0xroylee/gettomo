import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBaseline } from "../src/baseline.ts";

test("the opt-in baseline accepts seven days, excludes gaps, and leaves one day to correct entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "tomo-baseline-"));
  try {
    expect(openBaseline(dir)).toBeUndefined();
    const file = join(dir, "baseline.json");
    const start = "2026-12-28";
    writeFileSync(file, JSON.stringify({ start }));
    const week = openBaseline(dir)!;
    expect(week.snapshot("2026-12-27").active).toBe(false);
    expect(week.delivery("2026-12-27")).toBe(false);
    expect(week.record(start, { day: "2026-12-29", checks: 3 })).toBe(false);
    expect(week.record(start, { day: start, checks: 0, within: true })).toBe(true);
    expect(week.record("2027-01-03", { day: "2027-01-03", checks: 8, within: false })).toBe(true);
    const reopened = openBaseline(dir)!;
    const last = reopened.snapshot("2027-01-04");
    expect(last.elapsed).toHaveLength(7);
    expect(last.summary).toBe("2/7 days logged · 4.0 manual checks/day · 1/2 within 3 min");
    expect(last.results).toContain("No entry");
    expect(reopened.record("2027-01-04", { day: start, checks: 2 })).toBe(true);
    expect(reopened.snapshot("2027-01-04").summary).toBe(
      "2/7 days logged · 5.0 manual checks/day · 0/1 within 3 min",
    );
    const before = readFileSync(file, "utf8");
    expect(reopened.started("2027-01-04")).toBe(false);
    expect(reopened.record("2027-01-04", { day: "2027-01-04", checks: 1 })).toBe(false);
    expect(reopened.record("2027-01-05", { day: start, checks: 1 })).toBe(false);
    expect(reopened.snapshot("2027-01-05").active).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
