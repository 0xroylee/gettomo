import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  createPrivateDatabaseFile,
  enableSqliteWal,
  findExecutable,
  gettomoEnv,
  gitLine,
  isSqliteBusy,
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

test("read-only SQLite opens DELETE and checkpointed WAL snapshots and rejects concurrent or unavailable probes", () => {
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
      expect(reader.filename).toBe(":memory:");
      expect(reader.query("SELECT value FROM state ORDER BY rowid").all()).toEqual([
        { value: "saved" },
        { value: "from WAL" },
      ]);
      expect(reader.query("PRAGMA query_only").get()).toEqual({ query_only: 1 });
      expect(() => reader.run("DELETE FROM state")).toThrow();
    }
    expect(readFileSync(file)).toEqual(before);
    expect(existsSync(file + "-wal")).toBe(false);
    expect(existsSync(file + "-shm")).toBe(false);

    // 1. Concurrent -wal creation during snapshot open rejects with ReadonlyDatabaseChanged.
    const query = Database.prototype.query;
    let probes = 0;
    const walRace = function (this: Database, sql: string) {
      if (sql === "PRAGMA schema_version") {
        probes += 1;
        expect(this.filename).toBe(":memory:");
        writeFileSync(file + "-wal", "");
      }
      return query.call(this, sql);
    };
    let spy = spyOn(Database.prototype, "query").mockImplementation(walRace as typeof query);
    try {
      expect(() => openReadonlyDatabase(file)).toThrow(ReadonlyDatabaseChanged);
      expect(probes).toBe(1);
    } finally {
      spy.mockRestore();
      if (existsSync(file + "-wal")) unlinkSync(file + "-wal");
    }

    // 2. Concurrent database replacement without a -wal sidecar (both valid and corrupt) rejects
    // with ReadonlyDatabaseChanged, while an unchanged corrupt WAL file propagates its SQLite error.
    const replacement = join(dir, "replacement.db");
    writeFileSync(replacement, before);
    probes = 0;
    const replaceValidRace = function (this: Database, sql: string) {
      if (sql === "PRAGMA schema_version") {
        probes += 1;
        renameSync(replacement, file);
      }
      return query.call(this, sql);
    };
    spy = spyOn(Database.prototype, "query").mockImplementation(replaceValidRace as typeof query);
    try {
      expect(() => openReadonlyDatabase(file)).toThrow(ReadonlyDatabaseChanged);
      expect(probes).toBe(1);
    } finally {
      spy.mockRestore();
    }

    probes = 0;
    const replaceCorruptRace = function (this: Database, sql: string) {
      if (sql === "PRAGMA schema_version") {
        probes += 1;
        const corrupt = join(dir, "corrupt.db");
        writeFileSync(corrupt, "not a sqlite database");
        renameSync(corrupt, file);
        throw Object.assign(new Error("file is not a database"), { code: "SQLITE_NOTADB" });
      }
      return query.call(this, sql);
    };
    spy = spyOn(Database.prototype, "query").mockImplementation(replaceCorruptRace as typeof query);
    try {
      expect(() => openReadonlyDatabase(file)).toThrow(ReadonlyDatabaseChanged);
      expect(probes).toBe(1);
    } finally {
      spy.mockRestore();
    }

    const corruptStatic = join(dir, "corrupt-static.db");
    const brokenHeader = new Uint8Array(before);
    brokenHeader.fill(0xff, 100, Math.min(brokenHeader.length, 512));
    writeFileSync(corruptStatic, brokenHeader);
    let staticError: unknown;
    try {
      using bad = openReadonlyDatabase(corruptStatic);
      bad.query("SELECT * FROM sqlite_master").all();
    } catch (failure) {
      staticError = failure;
    }
    expect(staticError).toBeInstanceOf(Error);
    expect(staticError).not.toBeInstanceOf(ReadonlyDatabaseChanged);
    expect(String((staticError as { code?: unknown }).code)).toStartWith("SQLITE_");

    writeFileSync(file, before);

    // 3. Both non-zero exits (including unmarked exitCode 1 from startup/config failure) and
    // unframed stdout fail closed with SQLITE_CANTOPEN instead of falling back to a disk open.
    for (const mocked of [
      { exitCode: 1, stdout: new TextEncoder().encode("error: Invalid bunfig.toml\n") },
      { exitCode: 2, stdout: new Uint8Array(0) },
      { exitCode: 0, stdout: new TextEncoder().encode("unexpected output\n") },
    ]) {
      probes = 0;
      spy = spyOn(Database.prototype, "query").mockImplementation(function (
        this: Database,
        sql: string,
      ) {
        probes += 1;
        return query.call(this, sql);
      } as typeof query);
      const spawnSpy = spyOn(Bun, "spawnSync").mockReturnValue({
        exitCode: mocked.exitCode,
        stdout: Buffer.from(mocked.stdout),
        success: mocked.exitCode === 0,
      } as ReturnType<typeof Bun.spawnSync>);
      try {
        let unavailableError: unknown;
        try {
          openReadonlyDatabase(file);
        } catch (failure) {
          unavailableError = failure;
        }
        expect(unavailableError).toBeInstanceOf(Error);
        expect(unavailableError).not.toBeInstanceOf(ReadonlyDatabaseChanged);
        expect((unavailableError as { code?: unknown }).code).toBe("SQLITE_CANTOPEN");
        expect(probes).toBe(0);
        expect(existsSync(file + "-wal")).toBe(false);
        expect(existsSync(file + "-shm")).toBe(false);
      } finally {
        spawnSpy.mockRestore();
        spy.mockRestore();
      }
    }

    // 4. Replacing a rollback-journal database with a sidecar-free WAL database right after header
    // classification rejects with ReadonlyDatabaseChanged before reaching the raw disk probe, both
    // without sidecars and when an orphaned -shm file is present.
    for (const withOrphanedShm of [false, true]) {
      {
        using db = openExistingDatabase(file);
        db.run("PRAGMA journal_mode = DELETE");
      }
      if (withOrphanedShm) writeFileSync(file + "-shm", "");
      else if (existsSync(file + "-shm")) unlinkSync(file + "-shm");

      const walReplacement = join(dir, "wal-replacement.db");
      writeFileSync(walReplacement, before);
      probes = 0;
      let swapped = false;
      const realSpawnSync = Bun.spawnSync.bind(Bun);
      spy = spyOn(Database.prototype, "query").mockImplementation(function (
        this: Database,
        sql: string,
      ) {
        probes += 1;
        return query.call(this, sql);
      } as typeof query);
      const swapAfterProbe = spyOn(Bun, "spawnSync").mockImplementation(((...args: unknown[]) => {
        const res = (realSpawnSync as (...a: unknown[]) => ReturnType<typeof Bun.spawnSync>)(
          ...args,
        );
        expect(new TextDecoder().decode(res.stdout)).toBe("GETTOMO_SQLITE_PROBE:rollback\n");
        renameSync(walReplacement, file);
        swapped = true;
        return res;
      }) as typeof Bun.spawnSync);
      try {
        expect(() => openReadonlyDatabase(file)).toThrow(ReadonlyDatabaseChanged);
        expect(swapped).toBe(true);
        expect(probes).toBe(0);
        expect(existsSync(file + "-wal")).toBe(false);
        expect(existsSync(file + "-shm")).toBe(withOrphanedShm);
      } finally {
        swapAfterProbe.mockRestore();
        spy.mockRestore();
        if (existsSync(file + "-shm")) unlinkSync(file + "-shm");
      }
    }

    // 5. Inline WAL and DELETE-mode reads succeed even when TMPDIR points to a nonexistent path.
    {
      using db = openExistingDatabase(file);
      db.run("PRAGMA journal_mode = DELETE");
    }
    if (existsSync(file + "-shm")) unlinkSync(file + "-shm");
    const previousTmp = process.env["TMPDIR"];
    process.env["TMPDIR"] = join(dir, "nonexistent-tmpdir");
    try {
      {
        using deleteReader = openReadonlyDatabase(file);
        expect(deleteReader.filename).toBe(realpathSync(file));
        expect(deleteReader.query("SELECT value FROM state ORDER BY rowid").all()).toEqual([
          { value: "saved" },
          { value: "from WAL" },
        ]);
      }
      writeFileSync(file, before);
      {
        using walReader = openReadonlyDatabase(file);
        expect(walReader.filename).toBe(":memory:");
        expect(walReader.query("SELECT value FROM state ORDER BY rowid").all()).toEqual([
          { value: "saved" },
          { value: "from WAL" },
        ]);
      }
      expect(existsSync(file + "-wal")).toBe(false);
    } finally {
      if (previousTmp === undefined) delete process.env["TMPDIR"];
      else process.env["TMPDIR"] = previousTmp;
    }

    // 6. Fallback path for non-WAL headers when a VFS reports SQLITE_CANTOPEN on direct read-only open.
    {
      using db = openExistingDatabase(file);
      db.run("PRAGMA journal_mode = DELETE");
    }
    probes = 0;
    const fallbackRace = function (this: Database, sql: string) {
      if (sql === "PRAGMA schema_version") {
        if (++probes === 1) {
          expect(this.filename).toBe(realpathSync(file));
          throw Object.assign(new Error("test open failure"), { code: "SQLITE_CANTOPEN" });
        }
        expect(this.filename).toBe(":memory:");
        writeFileSync(file + "-wal", "");
      }
      return query.call(this, sql);
    };
    spy = spyOn(Database.prototype, "query").mockImplementation(fallbackRace as typeof query);
    try {
      expect(() => openReadonlyDatabase(file)).toThrow(ReadonlyDatabaseChanged);
      expect(probes).toBe(2);
    } finally {
      spy.mockRestore();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("read-only SQLite preserves multi-page snapshot isolation across concurrent WAL checkpoints", () => {
  const dir = mkdtempSync(join(tmpdir(), "gettomo-readonly-isolation-"));
  const file = join(dir, "ledger.db");
  try {
    createPrivateDatabaseFile(file);
    {
      using writer = openExistingDatabase(file);
      writer.run("PRAGMA page_size = 512");
      enableSqliteWal(writer, 5000);
      writer.exec(
        "CREATE TABLE tasks(id INT PRIMARY KEY, body TEXT); CREATE TABLE receipts(id INT PRIMARY KEY, body TEXT);",
      );
      const pad = "a".repeat(300);
      for (let id = 1; id <= 24; id++) {
        writer.run("INSERT INTO tasks VALUES (?, ?)", [id, `v1-task-${id}-${pad}`]);
        writer.run("INSERT INTO receipts VALUES (?, ?)", [id, `v1-receipt-${id}-${pad}`]);
      }
      writer.run("PRAGMA wal_checkpoint(TRUNCATE)");
    }
    for (const suffix of ["-wal", "-shm"]) {
      if (existsSync(file + suffix)) unlinkSync(file + suffix);
    }

    using reader = openReadonlyDatabase(file);
    expect(existsSync(file + "-wal")).toBe(false);
    expect(existsSync(file + "-shm")).toBe(false);
    reader.exec("BEGIN DEFERRED");
    const firstTask = reader
      .query<{ body: string }, []>("SELECT body FROM tasks WHERE id = 1")
      .get();
    expect(firstTask?.body.startsWith("v1-task-1-")).toBe(true);

    // Concurrent writer updates all pages and checkpoints into the main DB file mid-transaction.
    {
      using writer = openExistingDatabase(file);
      const pad2 = "b".repeat(300);
      for (let id = 1; id <= 24; id++) {
        writer.run("UPDATE tasks SET body = ? WHERE id = ?", [`v2-task-${id}-${pad2}`, id]);
        writer.run("UPDATE receipts SET body = ? WHERE id = ?", [`v2-receipt-${id}-${pad2}`, id]);
      }
      writer.run("PRAGMA wal_checkpoint(TRUNCATE)");
    }
    for (const suffix of ["-wal", "-shm"]) {
      if (existsSync(file + suffix)) unlinkSync(file + suffix);
    }

    const lastReceipt = reader
      .query<{ body: string }, []>("SELECT body FROM receipts WHERE id = 24")
      .get();
    const lastTask = reader
      .query<{ body: string }, []>("SELECT body FROM tasks WHERE id = 24")
      .get();
    reader.exec("COMMIT");
    expect(lastReceipt?.body.startsWith("v1-receipt-24-")).toBe(true);
    expect(lastTask?.body.startsWith("v1-task-24-")).toBe(true);

    // A fresh reader opened after the checkpoint sees the committed v2 snapshot without sidecars.
    using fresh = openReadonlyDatabase(file);
    const updatedReceipt = fresh
      .query<{ body: string }, []>("SELECT body FROM receipts WHERE id = 24")
      .get();
    expect(updatedReceipt?.body.startsWith("v2-receipt-24-")).toBe(true);
    expect(existsSync(file + "-wal")).toBe(false);
    expect(existsSync(file + "-shm")).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("read-only SQLite supports >128 MiB databases in both DELETE and sidecar-free WAL modes", () => {
  const dir = mkdtempSync(join(tmpdir(), "gettomo-readonly-large-"));
  const file = join(dir, "large.db");
  try {
    createPrivateDatabaseFile(file);
    const payloadBytes = 129 * 1024 * 1024;
    {
      using writer = openExistingDatabase(file);
      writer.run("PRAGMA page_size = 65536");
      writer.run("PRAGMA synchronous = OFF");
      writer.exec(
        "CREATE TABLE blobs(id INT PRIMARY KEY, payload BLOB); CREATE TABLE meta(id INT PRIMARY KEY, tag TEXT);",
      );
      writer.run("INSERT INTO blobs VALUES (1, zeroblob(?))", [payloadBytes]);
      writer.run("INSERT INTO meta VALUES (1, 'delete-v1')");
    }
    expect(statSync(file).size).toBeGreaterThan(128 * 1024 * 1024);

    // 1. >128 MiB DELETE-mode database opens directly via the locking VFS after 20-byte header classification.
    {
      using reader = openReadonlyDatabase(file);
      expect(reader.filename).toBe(realpathSync(file));
      expect(
        reader
          .query<{ len: number; tag: string }, []>(
            "SELECT (SELECT length(payload) FROM blobs WHERE id = 1) AS len, tag FROM meta WHERE id = 1",
          )
          .get(),
      ).toEqual({ len: payloadBytes, tag: "delete-v1" });
    }
    expect(existsSync(file + "-wal")).toBe(false);
    expect(existsSync(file + "-shm")).toBe(false);

    // 2. >128 MiB sidecar-free WAL database uses a private streamed temp snapshot, stays isolated
    // across a concurrent checkpoint, and removes its temporary directory on disposal.
    {
      using writer = openExistingDatabase(file);
      writer.run("PRAGMA synchronous = OFF");
      enableSqliteWal(writer, 5000);
      writer.run("UPDATE meta SET tag = 'wal-v1' WHERE id = 1");
      writer.run("PRAGMA wal_checkpoint(TRUNCATE)");
    }
    for (const suffix of ["-wal", "-shm"]) {
      if (existsSync(file + suffix)) unlinkSync(file + suffix);
    }

    const customTmp = join(dir, "configured-tmp");
    mkdirSync(customTmp, { mode: 0o700 });
    const previousCwd = process.cwd();
    const previousTmpdir = process.env["TMPDIR"];
    // Exercise a relative TMPDIR value so parent-side path resolution is required before changing child cwd.
    process.chdir(dir);
    process.env["TMPDIR"] = "configured-tmp";
    let snapDir = "";
    try {
      using reader = openReadonlyDatabase(file);
      snapDir = dirname(reader.filename);
      expect(realpathSync(dirname(snapDir))).toBe(realpathSync(customTmp));
      expect(existsSync(snapDir)).toBe(true);
      expect(existsSync(file + "-wal")).toBe(false);
      expect(existsSync(file + "-shm")).toBe(false);

      reader.exec("BEGIN DEFERRED");
      expect(reader.query<{ tag: string }, []>("SELECT tag FROM meta WHERE id = 1").get()).toEqual({
        tag: "wal-v1",
      });

      {
        using writer = openExistingDatabase(file);
        writer.run("PRAGMA synchronous = OFF");
        writer.run("UPDATE meta SET tag = 'wal-v2' WHERE id = 1");
        writer.run("PRAGMA wal_checkpoint(TRUNCATE)");
      }
      for (const suffix of ["-wal", "-shm"]) {
        if (existsSync(file + suffix)) unlinkSync(file + suffix);
      }

      expect(
        reader
          .query<{ len: number; tag: string }, []>(
            "SELECT (SELECT length(payload) FROM blobs WHERE id = 1) AS len, tag FROM meta WHERE id = 1",
          )
          .get(),
      ).toEqual({ len: payloadBytes, tag: "wal-v1" });
      reader.exec("COMMIT");
    } finally {
      process.chdir(previousCwd);
      if (previousTmpdir === undefined) delete process.env["TMPDIR"];
      else process.env["TMPDIR"] = previousTmpdir;
    }
    expect(existsSync(snapDir)).toBe(false);
    expect(existsSync(file + "-wal")).toBe(false);
    expect(existsSync(file + "-shm")).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("read-only SQLite follows symlinked WAL sidecars and preserves in-process POSIX locks", () => {
  const dir = mkdtempSync(join(tmpdir(), "gettomo-readonly-symlink-lock-"));
  try {
    // 1. Symlinked database sees active uncheckpointed WAL frames on the target, then uses an
    // isolated snapshot without sidecars once checkpointed and sidecars are removed.
    const realDir = join(dir, "real");
    const aliasDir = join(dir, "alias");
    mkdirSync(realDir);
    mkdirSync(aliasDir);
    const realFile = join(realDir, "state.db");
    const aliasFile = join(aliasDir, "link.db");
    createPrivateDatabaseFile(realFile);
    symlinkSync(realFile, aliasFile);
    {
      using writer = openExistingDatabase(realFile);
      enableSqliteWal(writer, 5000);
      writer.exec("CREATE TABLE items(name TEXT); INSERT INTO items VALUES ('base');");
      writer.run("PRAGMA wal_checkpoint(TRUNCATE)");
      writer.run("INSERT INTO items VALUES ('uncheckpointed')");
      expect(existsSync(realFile + "-wal")).toBe(true);
      expect(existsSync(aliasFile + "-wal")).toBe(false);
      {
        using reader = openReadonlyDatabase(aliasFile);
        expect(reader.filename).toBe(realpathSync(realFile));
        expect(reader.query("SELECT name FROM items ORDER BY rowid").all()).toEqual([
          { name: "base" },
          { name: "uncheckpointed" },
        ]);
      }
      writer.run("PRAGMA wal_checkpoint(TRUNCATE)");
    }
    for (const suffix of ["-wal", "-shm"]) {
      if (existsSync(realFile + suffix)) unlinkSync(realFile + suffix);
    }
    {
      using reader = openReadonlyDatabase(aliasFile);
      expect(reader.filename).toBe(":memory:");
      expect(reader.query("SELECT name FROM items ORDER BY rowid").all()).toEqual([
        { name: "base" },
        { name: "uncheckpointed" },
      ]);
    }
    expect(existsSync(realFile + "-wal")).toBe(false);
    expect(existsSync(aliasFile + "-wal")).toBe(false);

    // 2. Opening and closing a read-only handle in the same process preserves an active DELETE-mode
    // transaction's POSIX advisory lock against a second OS process.
    const lockFile = join(dir, "locked.db");
    createPrivateDatabaseFile(lockFile);
    using writer = openExistingDatabase(lockFile);
    writer.exec("CREATE TABLE locked(v TEXT); INSERT INTO locked VALUES ('committed');");

    const secondProcessBlocked = (): boolean => {
      const child = Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          "-e",
          [
            'import { Database } from "bun:sqlite";',
            "const db = new Database(process.env.LOCK_DB);",
            'db.run("PRAGMA busy_timeout = 0");',
            "try {",
            '  db.exec("BEGIN IMMEDIATE");',
            "  process.exit(0);",
            "} catch {",
            "  process.exit(10);",
            "} finally {",
            "  db.close();",
            "}",
          ].join("\n"),
        ],
        {
          env: { BUN_BE_BUN: "1", LOCK_DB: lockFile },
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        },
      );
      return child.exitCode === 10;
    };

    writer.exec("BEGIN IMMEDIATE");
    {
      using reader = openReadonlyDatabase(lockFile, 100);
      expect(reader.query("SELECT v FROM locked").all()).toEqual([{ v: "committed" }]);
    }
    expect(secondProcessBlocked()).toBe(true);
    writer.exec("ROLLBACK");

    writer.exec("BEGIN EXCLUSIVE");
    let exclusiveErr: unknown;
    try {
      using reader = openReadonlyDatabase(lockFile, 50);
      reader.query("SELECT v FROM locked").all();
    } catch (error) {
      exclusiveErr = error;
    }
    expect(isSqliteBusy(exclusiveErr)).toBe(true);
    expect(secondProcessBlocked()).toBe(true);
    writer.exec("ROLLBACK");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
