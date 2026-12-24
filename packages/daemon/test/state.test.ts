import { describe, test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openState } from "../src/state.ts";
import { nextDue } from "../src/coordinator.ts";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { FriendRegistry, HostEnv } from "@gettomo/core";
import { coordinator, type Execute, duration } from "../src/index.ts";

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

test("coordinator upgrades both older schema versions and preserves unreadable cwd bytes", async () => {
  for (const version of [1, 2]) {
    const home = mkdtempSync(join(tmpdir(), "coordinator-cwd-"));
    const file = join(home, "coordinator.db");
    const execute: Execute = (program) =>
      Effect.runPromise(
        program.pipe(
          Effect.provideService(
            FriendRegistry,
            FriendRegistry.of({ ...({} as typeof FriendRegistry.Service), home }),
          ),
          Effect.provideService(
            HostEnv,
            HostEnv.of({ ...({} as typeof HostEnv.Service), cwd: home }),
          ),
        ) as Effect.Effect<any, any>,
      );
    const run = (action: string) =>
      execute(coordinator({ args: [action], reset: async () => {} }, execute));
    try {
      await run("status");
      const seed = new Database(file);
      seed.exec("ALTER TABLE control DROP COLUMN cwd; PRAGMA user_version=" + version);
      if (version === 1)
        for (const col of ["progress", "quietSince", "changed"])
          seed.exec("ALTER TABLE snapshot DROP COLUMN " + col);
      seed.run("UPDATE control SET instance='legacy', pid=123");
      seed.close();
      const lock = new Database(join(home, "coordinator.lock"));
      lock.run("BEGIN IMMEDIATE");
      try {
        expect(await run("status")).toMatchObject({ running: true, cwd: null, pid: 123 });
        expect(await run("start")).toMatchObject({ running: true, cwd: null, pid: 123 });
      } finally {
        lock.close();
      }
      expect(await run("status")).toMatchObject({ running: false, cwd: null, pid: null });
      const db = new Database(file);
      expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 3 });
      db.run("UPDATE control SET cwd=?", ["relative/path"]);
      db.close();
      const damaged = readFileSync(file);
      await expect(run("status")).rejects.toMatchObject({ code: "blocked" });
      expect(readFileSync(file)).toEqual(damaged);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});

test.each([
  [1, "DROP TABLE jobs"],
  [2, "DROP TABLE jobs"],
  [1, "ALTER TABLE control DROP COLUMN stopped"],
  [2, "ALTER TABLE control DROP COLUMN stopped"],
  [3, "ALTER TABLE control DROP COLUMN stopped"],
  [1, "UPDATE control SET instance=''"],
  [2, "UPDATE control SET instance='  '"],
  [3, "UPDATE control SET instance=''"],
  [3, "UPDATE control SET pid=12"],
  [3, "UPDATE control SET instance='active', pid=0"],
  [3, "UPDATE control SET groupName='INVALID!'"],
  [3, "UPDATE control SET stopped=2"],
  [3, "UPDATE control SET cwd='/orphan'"],
  [2, "UPDATE control SET instance='active', pid=NULL"],
  [3, "UPDATE control SET instance='active', pid=NULL"],
  [
    2,
    `CREATE TABLE extra_control AS SELECT * FROM control;
       DROP TABLE control;
       ALTER TABLE extra_control RENAME TO control;
       INSERT INTO control(id,stopped) VALUES(2,0)`,
  ],
  [3, "UPDATE control SET instance='active', pid=123, cwd='/project' || char(27) || '[2J'"],
  [3, "UPDATE control SET instance='active', pid=123, cwd='/project' || char(133)"],
] as const)("coordinator v%i refuses %s without changing bytes", (version, corrupt) => {
  const home = mkdtempSync(join(tmpdir(), "coordinator-corrupt-"));
  const file = join(home, "coordinator.db");
  try {
    const state = openState(home);
    try {
      if (version < 3) state.db.exec("ALTER TABLE control DROP COLUMN cwd");
      if (version === 1)
        for (const column of ["progress", "quietSince", "changed"])
          state.db.exec("ALTER TABLE snapshot DROP COLUMN " + column);
      state.db.exec("PRAGMA user_version=" + version);
      state.db.exec(corrupt);
    } finally {
      state.close();
    }
    const before = readFileSync(file);
    expect(() => openState(home)).toThrow();
    expect(Buffer.compare(before, readFileSync(file))).toBe(0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("control reads refuse damage introduced after opening the database", () => {
  const home = mkdtempSync(join(tmpdir(), "coordinator-control-"));
  const state = openState(home);
  try {
    state.db.run("UPDATE control SET stopped=2");
    expect(() => state.control()).toThrow("invalid coordinator control row");
    expect(() => state.status()).toThrow("invalid coordinator control row");
    state.db.run("UPDATE control SET stopped=0, instance='active', pid=NULL");
    expect(() => state.control()).toThrow("invalid coordinator control row");
    state.db.exec(`UPDATE control SET instance=NULL;
      CREATE TABLE extra_control AS SELECT * FROM control;
      DROP TABLE control;
      ALTER TABLE extra_control RENAME TO control;
      INSERT INTO control(id,stopped) VALUES(2,0)`);
    expect(() => state.control()).toThrow("expected one coordinator control row");
  } finally {
    state.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("status probes a held coordinator lock without waiting for its owner", () => {
  const home = mkdtempSync(join(tmpdir(), "coordinator-probe-"));
  const state = openState(home);
  const lock = new Database(join(home, "coordinator.lock"));
  try {
    state.db.run("UPDATE control SET instance='held', pid=123");
    lock.run("BEGIN IMMEDIATE");
    const started = performance.now();
    for (let probe = 0; probe < 6; probe++)
      expect(state.statusSnapshot().status.running).toBe(true);
    expect(performance.now() - started).toBeLessThan(450);
  } finally {
    lock.close();
    state.close();
    rmSync(home, { recursive: true, force: true });
  }
});
