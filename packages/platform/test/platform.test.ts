import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPrivateDatabaseFile,
  enableSqliteWal,
  findExecutable,
  gettomoEnv,
  gitLine,
  openExistingDatabase,
  openReadonlyDatabase,
  ReadonlyDatabaseChanged,
  withoutGitLocation,
  writePrivateFileAtomic,
} from "../src/index.ts";

test("private database creation is idempotent and opening never creates a missing file", () => {
  const dir = mkdtempSync(join(tmpdir(), "gettomo-platform-db-"));
  try {
    const parent = join(dir, "data");
    const file = join(parent, "store.db");
    expect(() => openExistingDatabase(file)).toThrow();
    expect(readdirSync(dir)).toEqual([]);
    createPrivateDatabaseFile(file);
    expect(statSync(parent).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    {
      using db = openExistingDatabase(file);
      db.exec("CREATE TABLE values_table(value TEXT); INSERT INTO values_table VALUES('save');");
    }
    const before = readFileSync(file);
    createPrivateDatabaseFile(file);
    expect(readFileSync(file)).toEqual(before);
    using reader = openExistingDatabase(file, true);
    expect(reader.query("SELECT value FROM values_table").get()).toEqual({ value: "save" });
    expect(() => reader.run("DELETE FROM values_table")).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("atomic private writes replace whole files and clean up only their own temporary files", () => {
  const dir = mkdtempSync(join(tmpdir(), "gettomo-platform-write-"));
  try {
    const file = join(dir, "config");
    const directory = join(dir, "keep");
    const otherTemp = join(dir, "config.other.tmp");
    mkdirSync(directory);
    writeFileSync(otherTemp, "another writer");
    writePrivateFileAtomic(file, "before");
    writePrivateFileAtomic(file, "after");
    expect(readFileSync(file, "utf8")).toBe("after");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(() => writePrivateFileAtomic(directory, "cannot replace a directory")).toThrow();
    expect(readdirSync(dir).toSorted()).toEqual(["config", "config.other.tmp", "keep"]);
    expect(readFileSync(otherTemp, "utf8")).toBe("another writer");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("environment lookup keeps explicit values and only uses the supplied PATH and Git location", () => {
  const dir = mkdtempSync(join(tmpdir(), "gettomo-platform-path-"));
  try {
    const bin = join(dir, "gettomo-test-tool");
    writeFileSync(bin, "");
    chmodSync(bin, 0o700);
    const env = {
      PATH: dir,
      GIT_DIR: "/other",
      GIT_INDEX_FILE: "/other/index",
      GIT_CONFIG_NOSYSTEM: "1",
      GETTOMO_RUNTIME: "",
      FRIENDS_RUNTIME: "orca",
      UNSET: undefined,
    };
    expect(gettomoEnv(env, "RUNTIME")).toBe("");
    expect(gettomoEnv({ FRIENDS_RUNTIME: "orca" }, "RUNTIME")).toBe("orca");
    expect(gettomoEnv({}, "RUNTIME")).toBeUndefined();
    expect(findExecutable(env, "gettomo-test-tool")).toBe(bin);
    expect(findExecutable({}, "gettomo-test-tool")).toBeNull();
    expect(withoutGitLocation(env)).toEqual({
      PATH: dir,
      GIT_CONFIG_NOSYSTEM: "1",
      GETTOMO_RUNTIME: "",
      FRIENDS_RUNTIME: "orca",
    });
    expect(env.GIT_DIR).toBe("/other");
    expect(gitLine(" /checkout path \n")).toBe(" /checkout path ");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("read-only SQLite opens DELETE and checkpointed WAL state and rejects a returning WAL", () => {
  const dir = mkdtempSync(join(tmpdir(), "gettomo-readonly-db-"));
  const file = join(dir, "state with spaces.db");
  try {
    createPrivateDatabaseFile(file);
    {
      using db = openExistingDatabase(file);
      db.exec("CREATE TABLE state(value TEXT); INSERT INTO state VALUES ('saved');");
    }
    {
      using reader = openReadonlyDatabase(file, 800);
      expect(reader.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 800 });
      expect(reader.query("SELECT value FROM state").get()).toEqual({ value: "saved" });
      expect(() => reader.run("DELETE FROM state")).toThrow();
    }
    {
      using db = openExistingDatabase(file);
      enableSqliteWal(db, 5000);
      db.run("INSERT INTO state VALUES ('from WAL')");
      {
        using reader = openReadonlyDatabase(file);
        expect(reader.query("SELECT value FROM state ORDER BY rowid").all()).toEqual([
          { value: "saved" },
          { value: "from WAL" },
        ]);
      }
      db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    }
    for (const suffix of ["-wal", "-shm"]) {
      if (existsSync(file + suffix)) unlinkSync(file + suffix);
    }
    const before = readFileSync(file);
    expect([...before.subarray(18, 20)]).toEqual([2, 2]);
    {
      using reader = openReadonlyDatabase(file);
      expect(reader.query("SELECT value FROM state ORDER BY rowid").all()).toEqual([
        { value: "saved" },
        { value: "from WAL" },
      ]);
      expect(reader.query("PRAGMA query_only").get()).toEqual({ query_only: 1 });
      expect(() => reader.run("DELETE FROM state")).toThrow();
    }
    expect(readFileSync(file)).toEqual(before);
    expect(existsSync(file + "-wal")).toBe(false);

    // Force the initial read to take the immutable path on every VFS, then
    // simulate a writer arriving between the immutable probe and its recheck.
    const query = Database.prototype.query;
    let probes = 0;
    const race = function (this: Database, sql: string) {
      if (sql === "PRAGMA schema_version") {
        if (++probes === 1)
          throw Object.assign(new Error("test open failure"), { code: "SQLITE_CANTOPEN" });
        writeFileSync(file + "-wal", "");
      }
      return query.call(this, sql);
    };
    const spy = spyOn(Database.prototype, "query").mockImplementation(race as typeof query);
    try {
      let error: unknown;
      try {
        using reader = openReadonlyDatabase(file);
        expect(reader.query("PRAGMA query_only").get()).toEqual({ query_only: 1 });
      } catch (failure) {
        error = failure;
      }
      expect(error).toBeInstanceOf(ReadonlyDatabaseChanged);
      expect(probes).toBe(2);
    } finally {
      spy.mockRestore();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
