import { Database } from "bun:sqlite";
import {
  type BigIntStats,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from "./private-files.ts";

const PROBE_PREFIX = "GETTOMO_SQLITE_PROBE:";

// All valid child classifications exit 0 with an explicit framed stdout prefix so Bun startup or
// runtime failures (which exit non-zero or lack the prefix) never masquerade as rollback headers.
const SNAPSHOT_PROBE_SCRIPT = [
  'import { createHash } from "node:crypto";',
  'import { chmodSync, closeSync, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync, writeSync } from "node:fs";',
  'import { join } from "node:path";',
  "const target = process.env.GETTOMO_SQLITE_PROBE_TARGET;",
  "const alias = process.env.GETTOMO_SQLITE_PROBE_ALIAS;",
  "const tempRoot = process.env.GETTOMO_SQLITE_PROBE_TMPDIR;",
  'const force = process.env.GETTOMO_SQLITE_PROBE_FORCE === "1";',
  'const checkShm = process.env.GETTOMO_SQLITE_PROBE_SHM === "1";',
  "if (!target || !alias || !tempRoot) process.exit(2);",
  "const INLINE_MAX = 16 * 1024 * 1024;",
  'const MAGIC = "SQLite format 3\\0";',
  'const PREFIX = "GETTOMO_SQLITE_PROBE:";',
  "const emit = (tag, payload) => {",
  '  const head = new TextEncoder().encode(PREFIX + tag + "\\n");',
  "  if (!payload || payload.byteLength === 0) {",
  "    writeFileSync(1, head);",
  "    return;",
  "  }",
  "  const combined = new Uint8Array(head.byteLength + payload.byteLength);",
  "  combined.set(head, 0);",
  "  combined.set(payload, head.byteLength);",
  "  writeFileSync(1, combined);",
  "};",
  "const hasSidecar = () => {",
  '  const suffixes = checkShm ? ["-wal", "-shm", "-journal"] : ["-wal", "-journal"];',
  "  for (const s of suffixes) {",
  "    if (lstatSync(target + s, { throwIfNoEntry: false })) return true;",
  "    if (alias !== target && lstatSync(alias + s, { throwIfNoEntry: false })) return true;",
  "  }",
  "  return false;",
  "};",
  "const headerKind = (buf, len) => {",
  '  if (len === 0) return "rollback";',
  '  if (len < 20) return "malformed";',
  '  const magic = new TextDecoder("latin1").decode(buf.subarray(0, 16));',
  '  if (magic !== MAGIC) return "malformed";',
  '  if (buf[18] === 1 && buf[19] === 1) return "rollback";',
  '  if (buf[18] === 2 && buf[19] === 2) return "wal";',
  '  return "malformed";',
  "};",
  "try {",
  "  if (hasSidecar()) { emit('changed'); process.exit(0); }",
  "  let initialSize = 0n;",
  "  {",
  "    let fd;",
  "    let n = 0;",
  "    const head = new Uint8Array(20);",
  "    try {",
  '      fd = openSync(target, "r");',
  "      const st = fstatSync(fd, { bigint: true });",
  "      if (!st.isFile()) process.exit(2);",
  "      initialSize = st.size;",
  "      n = readSync(fd, head, 0, 20, 0);",
  "    } finally {",
  "      if (fd !== undefined) closeSync(fd);",
  "    }",
  "    if (hasSidecar()) { emit('changed'); process.exit(0); }",
  '    if (!force && headerKind(head, n) === "rollback") { emit("rollback"); process.exit(0); }',
  "  }",
  "  if (initialSize <= BigInt(INLINE_MAX)) {",
  "    const first = readFileSync(target);",
  "    if (hasSidecar() || BigInt(first.byteLength) > BigInt(INLINE_MAX)) { emit('changed'); process.exit(0); }",
  "    const second = readFileSync(target);",
  "    if (hasSidecar() || Buffer.compare(first, second) !== 0) { emit('changed'); process.exit(0); }",
  "    const kind = headerKind(first, first.byteLength);",
  '    if (kind === "rollback" && !force) { emit("rollback"); process.exit(0); }',
  '    emit(kind === "wal" ? "inline:wal" : "inline:raw", first);',
  "    process.exit(0);",
  "  }",
  '  const snapDir = mkdtempSync(join(tempRoot, "gettomo-sqlite-snap-"));',
  "  chmodSync(snapDir, 0o700);",
  '  const snapFile = join(snapDir, "snapshot.db");',
  "  try {",
  "    const chunk = new Uint8Array(1024 * 1024);",
  "    const firstHead = new Uint8Array(20);",
  "    let headFilled = 0;",
  '    const hash1 = createHash("sha256");',
  "    let total1 = 0;",
  "    let inFd;",
  "    let outFd;",
  "    try {",
  '      inFd = openSync(target, "r");',
  '      outFd = openSync(snapFile, "wx", 0o600);',
  "      for (;;) {",
  "        const n = readSync(inFd, chunk, 0, chunk.byteLength, null);",
  "        if (n === 0) break;",
  "        if (headFilled < 20) {",
  "          const take = Math.min(20 - headFilled, n);",
  "          firstHead.set(chunk.subarray(0, take), headFilled);",
  "          headFilled += take;",
  "        }",
  "        hash1.update(chunk.subarray(0, n));",
  "        let off = 0;",
  "        while (off < n) off += writeSync(outFd, chunk, off, n - off);",
  "        total1 += n;",
  "      }",
  "    } finally {",
  "      if (inFd !== undefined) closeSync(inFd);",
  "      if (outFd !== undefined) closeSync(outFd);",
  "    }",
  "    if (hasSidecar()) {",
  "      rmSync(snapDir, { recursive: true, force: true });",
  '      emit("changed");',
  "      process.exit(0);",
  "    }",
  '    const hash2 = createHash("sha256");',
  "    let total2 = 0;",
  "    let inFd2;",
  "    try {",
  '      inFd2 = openSync(target, "r");',
  "      for (;;) {",
  "        const n = readSync(inFd2, chunk, 0, chunk.byteLength, null);",
  "        if (n === 0) break;",
  "        hash2.update(chunk.subarray(0, n));",
  "        total2 += n;",
  "      }",
  "    } finally {",
  "      if (inFd2 !== undefined) closeSync(inFd2);",
  "    }",
  '    if (hasSidecar() || total1 !== total2 || hash1.digest("hex") !== hash2.digest("hex")) {',
  "      rmSync(snapDir, { recursive: true, force: true });",
  '      emit("changed");',
  "      process.exit(0);",
  "    }",
  "    const kind = headerKind(firstHead, headFilled);",
  '    if (kind === "rollback" && !force) {',
  "      rmSync(snapDir, { recursive: true, force: true });",
  '      emit("rollback");',
  "      process.exit(0);",
  "    }",
  '    if (kind === "wal") {',
  '      const patchFd = openSync(snapFile, "r+");',
  "      try {",
  "        writeSync(patchFd, new Uint8Array([1, 1]), 0, 2, 18);",
  "      } finally {",
  "        closeSync(patchFd);",
  "      }",
  "    }",
  '    emit("file:" + snapDir);',
  "    process.exit(0);",
  "  } catch (inner) {",
  "    rmSync(snapDir, { recursive: true, force: true });",
  "    throw inner;",
  "  }",
  "} catch (error) {",
  '  if (error && error.code === "ENOENT") { emit("changed"); process.exit(0); }',
  "  process.exit(2);",
  "}",
].join("\n");

interface SnapshotIdentity {
  readonly target: string;
  readonly stat: BigIntStats;
  readonly checkShm: boolean;
}

type ProbeOutcome =
  | { readonly kind: "non-wal" }
  | {
      readonly kind: "inline-snapshot";
      readonly bytes: Uint8Array;
      readonly normalizeWal: boolean;
    }
  | { readonly kind: "file-snapshot"; readonly snapDir: string }
  | { readonly kind: "changed" }
  | { readonly kind: "unavailable" };

const cantOpenError = () =>
  Object.assign(new Error("unable to open database file"), { code: "SQLITE_CANTOPEN" });

/**
 * Inspect headers and capture sidecar-free snapshots in a child process so closing raw descriptors
 * can never release POSIX fcntl advisory locks held by another SQLite connection in this process.
 */
function probeSnapshotOutOfProcess(
  alias: string,
  target: string,
  force: boolean,
  checkShm: boolean,
): ProbeOutcome {
  try {
    const tempRoot = resolve(tmpdir());
    const spawnCwd = lstatSync(tempRoot, { throwIfNoEntry: false })?.isDirectory()
      ? tempRoot
      : dirname(target);
    const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e", SNAPSHOT_PROBE_SCRIPT], {
      cwd: spawnCwd,
      env: {
        BUN_BE_BUN: "1",
        TMPDIR: tempRoot,
        GETTOMO_SQLITE_PROBE_TMPDIR: tempRoot,
        GETTOMO_SQLITE_PROBE_ALIAS: alias,
        GETTOMO_SQLITE_PROBE_TARGET: target,
        GETTOMO_SQLITE_PROBE_FORCE: force ? "1" : "0",
        GETTOMO_SQLITE_PROBE_SHM: checkShm ? "1" : "0",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    if (result.exitCode !== 0 || !result.stdout) return { kind: "unavailable" };
    const out = new Uint8Array(result.stdout);
    const newline = out.indexOf(10);
    if (newline === -1) return { kind: "unavailable" };
    const header = new TextDecoder("utf-8", { fatal: true }).decode(out.subarray(0, newline));
    if (!header.startsWith(PROBE_PREFIX)) return { kind: "unavailable" };
    const tag = header.slice(PROBE_PREFIX.length);
    const payload = out.subarray(newline + 1);
    if (tag === "rollback" && !force && payload.byteLength === 0) return { kind: "non-wal" };
    if (tag === "changed" && payload.byteLength === 0) return { kind: "changed" };
    if (tag === "inline:wal") {
      return { kind: "inline-snapshot", bytes: payload, normalizeWal: true };
    }
    if (tag === "inline:raw") {
      return { kind: "inline-snapshot", bytes: payload, normalizeWal: false };
    }
    if (tag.startsWith("file:") && payload.byteLength === 0) {
      const snapDir = tag.slice("file:".length);
      if (!snapDir) return { kind: "unavailable" };
      return { kind: "file-snapshot", snapDir };
    }
    return { kind: "unavailable" };
  } catch {
    return { kind: "unavailable" };
  }
}

/** Create a private SQLite file before an adapter opens it. Existing files keep their mode and bytes. */
export function createPrivateDatabaseFile(path: string): void {
  if (existsSync(path)) return;
  mkdirSync(dirname(path), { recursive: true, mode: PRIVATE_DIR_MODE });
  try {
    writeFileSync(path, "", { flag: "wx", mode: PRIVATE_FILE_MODE });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

/** Open a file whose path and format are governed by the calling adapter. */
export const openExistingDatabase = (path: string, readonly = false): Database =>
  new Database(path, { create: false, readonly, readwrite: !readonly, strict: true });

export class ReadonlyDatabaseChanged extends Error {
  constructor() {
    super("Database changed while opening a read-only snapshot. Retry the read.");
  }
}

/** Opens existing state for queries without initializing a database or changing its journal mode. */
export function openReadonlyDatabase(path: string, busyTimeoutMs = 5000): Database {
  const configure = (db: Database) => {
    try {
      db.run("PRAGMA query_only = ON");
      db.run(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
      // Access the schema now so WAL/VFS/corruption errors are handled before returning the handle.
      db.query("PRAGMA schema_version").get();
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  };
  const probe = (filename: string, readonly: boolean) =>
    configure(openExistingDatabase(filename, readonly));

  let target = path;
  let resolved = false;
  try {
    target = realpathSync(path);
    resolved = true;
  } catch {
    // Missing path, broken symlink, or unreadable parent falls through to SQLite's canonical open error.
  }
  const sidecar = (suffix: string) =>
    lstatSync(target + suffix, { throwIfNoEntry: false }) ??
    (target !== path ? lstatSync(path + suffix, { throwIfNoEntry: false }) : undefined);
  const wal = () => sidecar("-wal");
  const shm = () => sidecar("-shm");
  const journal = () => sidecar("-journal");

  const snapshotChanged = (before: SnapshotIdentity): boolean => {
    if (wal() || journal()) return true;
    if (before.checkShm && shm()) return true;
    try {
      if (realpathSync(path) !== before.target) return true;
    } catch {
      return true;
    }
    const after = lstatSync(before.target, { bigint: true, throwIfNoEntry: false });
    return (
      !after ||
      after.dev !== before.stat.dev ||
      after.ino !== before.stat.ino ||
      after.size !== before.stat.size ||
      after.mtimeNs !== before.stat.mtimeNs ||
      after.ctimeNs !== before.stat.ctimeNs
    );
  };

  const openInlineSnapshot = (
    before: SnapshotIdentity,
    bytes: Uint8Array,
    normalizeWal: boolean,
  ): Database => {
    if (snapshotChanged(before)) throw new ReadonlyDatabaseChanged();
    let db: Database | undefined;
    try {
      if (bytes.byteLength === 0) {
        db = configure(new Database(":memory:", { strict: true }));
      } else {
        const image = normalizeWal ? bytes.slice() : bytes;
        if (normalizeWal) {
          image[18] = 1;
          image[19] = 1;
        }
        db = configure(Database.deserialize(image, { readonly: true, strict: true }));
      }
    } catch (error) {
      if (snapshotChanged(before)) throw new ReadonlyDatabaseChanged();
      throw error;
    }
    if (snapshotChanged(before)) {
      db.close();
      throw new ReadonlyDatabaseChanged();
    }
    return db;
  };

  const openFileSnapshot = (before: SnapshotIdentity, snapDir: string): Database => {
    const removeSnapDir = () => {
      try {
        rmSync(snapDir, { recursive: true, force: true });
      } catch {}
    };
    try {
      if (snapshotChanged(before)) throw new ReadonlyDatabaseChanged();
      let db: Database | undefined;
      try {
        db = probe(join(snapDir, "snapshot.db"), true);
      } catch (error) {
        if (snapshotChanged(before)) throw new ReadonlyDatabaseChanged();
        throw error;
      }
      if (snapshotChanged(before)) {
        db.close();
        throw new ReadonlyDatabaseChanged();
      }
      const onProcessExit = () => removeSnapDir();
      process.once("exit", onProcessExit);
      const rawClose = db.close.bind(db);
      let cleaned = false;
      const closeWithCleanup = (throwOnError?: boolean) => {
        try {
          rawClose(throwOnError);
        } finally {
          if (!cleaned) {
            cleaned = true;
            process.off("exit", onProcessExit);
            removeSnapDir();
          }
        }
      };
      db.close = closeWithCleanup;
      db[Symbol.dispose] = () => closeWithCleanup(false);
      return db;
    } catch (error) {
      removeSnapDir();
      throw error;
    }
  };

  const trySnapshotOpen = (before: SnapshotIdentity, force: boolean): Database | null => {
    const outcome = probeSnapshotOutOfProcess(path, before.target, force, before.checkShm);
    if (outcome.kind === "non-wal") {
      if (snapshotChanged(before)) throw new ReadonlyDatabaseChanged();
      return null;
    }
    if (outcome.kind === "changed") throw new ReadonlyDatabaseChanged();
    if (outcome.kind === "unavailable") {
      if (snapshotChanged(before)) throw new ReadonlyDatabaseChanged();
      throw cantOpenError();
    }
    if (outcome.kind === "file-snapshot") {
      return openFileSnapshot(before, outcome.snapDir);
    }
    return openInlineSnapshot(before, outcome.bytes, outcome.normalizeWal);
  };

  if (resolved && !wal() && !journal()) {
    const stat = lstatSync(target, { bigint: true, throwIfNoEntry: false });
    if (!stat) throw new ReadonlyDatabaseChanged();
    if (!stat.isFile()) throw cantOpenError();
    // Isolate sidecar-free WAL snapshots (in memory up to 16 MiB, private temp copy above 16 MiB)
    // so Linux never creates -wal/-shm sidecars and later WAL checkpoints cannot tear reads.
    const snapshot = trySnapshotOpen({ target, stat, checkShm: !shm() }, false);
    if (snapshot) return snapshot;
  }

  let cantOpen: unknown;
  try {
    return probe(target, true);
  } catch (error) {
    if (!String((error as { code?: string }).code).startsWith("SQLITE_CANTOPEN")) throw error;
    cantOpen = error;
  }
  if (wal()?.size) return probe(target, false);
  if (!resolved || journal()) throw cantOpen;
  if (wal()) throw new ReadonlyDatabaseChanged();
  const fallbackStat = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (!fallbackStat) throw new ReadonlyDatabaseChanged();
  if (!fallbackStat.isFile()) throw cantOpen;
  const fallback = trySnapshotOpen({ target, stat: fallbackStat, checkShm: !shm() }, true);
  if (fallback) return fallback;
  throw cantOpen;
}

export const isSqliteBusy = (error: unknown): boolean => {
  const code = String((error as { code?: unknown }).code ?? "");
  return (
    code.startsWith("SQLITE_BUSY") ||
    code.startsWith("SQLITE_LOCKED") ||
    /database is (locked|busy)/i.test((error as Error).message ?? "")
  );
};

/** Call after validation. SQLite can bypass busy_timeout during the journal-mode switch. */
export function enableSqliteWal(db: Database, timeoutMs: number): void {
  for (let deadline = Date.now() + timeoutMs; ; ) {
    try {
      if (
        db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode !== "wal"
      )
        db.run("PRAGMA journal_mode = WAL");
      return;
    } catch (error) {
      if (!isSqliteBusy(error) || Date.now() >= deadline) throw error;
      Bun.sleepSync(20);
    }
  }
}
