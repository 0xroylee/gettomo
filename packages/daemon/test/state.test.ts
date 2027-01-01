import { testDir, removeTestDir } from "gettomo-test-support";
import { test, expect } from "bun:test";
import { writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { openState } from "../src/state.ts";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { FriendRegistry, HostEnv, retiredRuntime, orcaRemoved } from "@gettomo/core";
import { coordinator, type Execute } from "../src/index.ts";

const commandFor = (home: string) => {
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
  return (action: string) =>
    execute(coordinator({ args: [action], reset: async () => {} }, execute));
};

const unexpected: Execute = async () => {
  throw new Error("Unexpected daemon operation");
};

test("the daemon rejects a retired runtime before opening state or spawning a child", async () => {
  for (const selection of [
    { runtime: retiredRuntime.orca },
    { env: { GETTOMO_RUNTIME: retiredRuntime.orca } },
    { env: { FRIENDS_RUNTIME: retiredRuntime.orca } },
  ]) {
    const result = await Effect.runPromise(
      Effect.flip(
        coordinator({ args: ["start"], ...selection, reset: async () => {} }, unexpected),
      ),
    );
    expect(result).toMatchObject({ code: "usage", message: orcaRemoved });
  }
});

const seedLegacy = (db: Database, version: 1 | 2) => {
  db.exec(
    "ALTER TABLE control DROP COLUMN cwd; ALTER TABLE control ADD COLUMN groupName TEXT; PRAGMA user_version=" +
      version,
  );
};

test("an unreadable database is preserved", async () => {
  const dir = testDir("coordinator-test-");
  const path = join(dir, "coordinator.db");
  try {
    writeFileSync(path, "unreadable");
    await expect(commandFor(dir)("status")).rejects.toMatchObject({ code: "blocked" });
    expect(readFileSync(path, "utf8")).toBe("unreadable");
  } finally {
    removeTestDir(dir);
  }
});

test("daemon upgrades older v1 and v2 control tables and preserves unreadable cwd bytes", async () => {
  for (const version of [1, 2] as const) {
    const home = testDir("coordinator-cwd-");
    const file = join(home, "coordinator.db");
    const run = commandFor(home);
    try {
      await run("status");
      const seed = new Database(file);
      seedLegacy(seed, version);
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
      removeTestDir(home);
    }
  }
});

const replaceControlWithView = `ALTER TABLE control RENAME TO original_control;
  CREATE VIEW control AS SELECT * FROM original_control`;

// The built CLI covers exit code 4 in cli-e2e.test.ts. Calling coordinator() directly keeps the full malformed schema matrix fast.
test.each([
  [1, "ALTER TABLE control DROP COLUMN groupName"],
  [2, "ALTER TABLE control DROP COLUMN groupName"],
  [1, "ALTER TABLE control ADD COLUMN cwd INTEGER"],
  [2, "ALTER TABLE control ADD COLUMN cwd INTEGER"],
  [2, "ALTER TABLE control ADD COLUMN cwd TEXT; " + replaceControlWithView],
  [3, replaceControlWithView],
  [1, "ALTER TABLE control DROP COLUMN stopped"],
  [2, "ALTER TABLE control DROP COLUMN stopped"],
  [3, "ALTER TABLE control DROP COLUMN stopped"],
  [1, "UPDATE control SET instance=''"],
  [2, "UPDATE control SET instance='  '"],
  [3, "UPDATE control SET instance=''"],
  [3, "UPDATE control SET pid=12"],
  [3, "UPDATE control SET instance='active', pid=0"],
  [3, "ALTER TABLE control ADD COLUMN groupName TEXT; UPDATE control SET groupName='INVALID!'"],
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
] as const)("daemon v%i refuses %s without changing bytes", async (version, corrupt) => {
  const home = testDir("coordinator-corrupt-");
  const file = join(home, "coordinator.db");
  try {
    const run = commandFor(home);
    await run("status");
    const db = new Database(file);
    try {
      if (version !== 3) seedLegacy(db, version);
      db.exec(corrupt);
    } finally {
      db.close();
    }
    const before = readFileSync(file);
    await expect(run("status")).rejects.toMatchObject({ code: "blocked" });
    expect(readFileSync(file)).toEqual(before);
  } finally {
    removeTestDir(home);
  }
});

// Hold the database open across a mutation because a single CLI invocation cannot trigger this sequence.
test("control reads refuse damage introduced after opening the database", () => {
  const home = testDir("coordinator-control-");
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
    removeTestDir(home);
  }
});

test("status probes a held daemon lock without waiting for its owner", async () => {
  const home = testDir("coordinator-probe-");
  const run = commandFor(home);
  await run("status");
  const db = new Database(join(home, "coordinator.db"));
  const lock = new Database(join(home, "coordinator.lock"));
  try {
    db.run("UPDATE control SET instance='held', pid=123");
    lock.run("BEGIN IMMEDIATE");
    const started = performance.now();
    for (let probe = 0; probe < 6; probe++)
      expect(await run("status")).toMatchObject({ running: true });
    expect(performance.now() - started).toBeLessThan(450);
  } finally {
    lock.close();
    db.close();
    removeTestDir(home);
  }
});
