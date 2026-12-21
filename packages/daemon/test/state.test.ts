import { describe, test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openState } from "../src/state.ts";
import { nextDue } from "../src/coordinator.ts";
import { duration } from "../src/index.ts";

describe("coordinator state", () => {
  test("coalesce missed runs and preserve the original cadence", () => {
    expect(duration("1m", 60000)).toBe(60000);
    expect(duration("1d", 60000)).toBe(86400000);
    for (const raw of ["-1s", "1", "24.5h", "59s", "366d"])
      expect(() => duration(raw, 60000)).toThrow();
    const period = 60000;
    for (const offset of [0, 1, period - 1, period, period * 100 + 4]) {
      const next = nextDue(42, period, 42 + offset);
      expect((next - 42) % period).toBe(0);
      expect(next).toBeGreaterThan(42 + offset);
      expect(next).toBeLessThanOrEqual(42 + offset + period);
    }
  });
  test("an unreadable database is preserved", () => {
    const dir = mkdtempSync(join(tmpdir(), "coordinator-test-"));
    const path = join(dir, "coordinator.db");
    try {
      writeFileSync(path, "unreadable");
      expect(() => openState(dir)).toThrow();
      expect(readFileSync(path, "utf8")).toBe("unreadable");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
