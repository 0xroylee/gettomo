import { expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPrivateDatabaseFile,
  findExecutable,
  gettomoEnv,
  gitLine,
  openExistingDatabase,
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
