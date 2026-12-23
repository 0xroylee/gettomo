import { Database } from "bun:sqlite";
import { existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import {
  FriendsError,
  type NoteEntry,
  type ProjectNote,
  type ProjectNotes,
  type ProjectRef,
} from "@gettomo/core";
import { Effect } from "effect";

type NotesShape = (typeof ProjectNotes)["Service"];

const NOTES_VERSION = 1;
const MAX_TEXT = 2000;

const SCHEMA = `
CREATE TABLE notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  integrity TEXT NOT NULL
) STRICT;
`;

// name:type:notnull:pk of every column, as PRAGMA table_info reports them.
const COLUMNS =
  "id:INTEGER:0:1,project:TEXT:1:0,text:TEXT:1:0,created_at:TEXT:1:0,updated_at:TEXT:1:0,integrity:TEXT:1:0";

// Inherited location variables would point Git at another repository than `cwd`.
const LOCATIONS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
];

type Env = Readonly<Record<string, string | undefined>>;
type Row = Record<string, unknown>;

/** Runs Git without a prompt or shell. Returns stdout, or null on any failure. */
const git = (env: Env, cwd: string, args: Array<string>): string | null => {
  const bin = Bun.which("git", { PATH: env["PATH"] ?? "" });
  if (!bin) return null;
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !LOCATIONS.includes(key)) clean[key] = value;
  }
  try {
    const run = Bun.spawnSync([bin, ...args], {
      cwd,
      env: clean,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    return run.exitCode === 0 ? run.stdout.toString() : null;
  } catch {
    return null;
  }
};

// Git ends each value with one newline; paths may otherwise contain spaces.
const line = (output: string | null): string | null =>
  output === null ? null : output.endsWith("\n") ? output.slice(0, -1) : output;

const real = (path: string): string | null => {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
};

/** Path part of a remote: no query, fragment, empty segments, trailing slashes or `.git`. */
const remotePath = (path: string): string =>
  path
    .replace(/[?#].*$/s, "")
    .split("/")
    .filter((part) => part !== "")
    .join("/")
    .replace(/\.git$/, "");

const DEFAULT_PORTS: Record<string, string> = {
  http: "80",
  https: "443",
  ssh: "22",
  "git+ssh": "22",
  "ssh+git": "22",
  git: "9418",
};

export type Remote =
  | { readonly kind: "network"; readonly label: string }
  | { readonly kind: "local"; readonly path: string };

const network = (host: string, port: string, path: string, scheme = ""): Remote | null => {
  // A password containing "/" leaves part of the credential before the path's "@".
  if (host === "" || path.includes("@")) return null;
  const keep = port !== "" && port !== DEFAULT_PORTS[scheme] ? `:${port}` : "";
  const where = `${host.toLowerCase()}${keep}`;
  return { kind: "network", label: path === "" ? where : `${where}/${path}` };
};

/**
 * Credential-free identity of a raw `remote.origin.url`. Network remotes become
 * `host[:port]/path`: host lowercased, a non-default port kept, and scheme, userinfo, query
 * and fragment dropped. Local paths and `file://` URLs without a host are returned as
 * absolute paths. A `file://` URL naming another host stays a network identity. Returns null
 * when the value has no usable host or path, or could still carry part of a credential.
 */
export const parseRemote = (raw: string, base: string): Remote | null => {
  const url = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)(.*)$/is.exec(raw);
  if (url !== null) {
    const [, rawScheme = "", authority = "", rest = ""] = url;
    const scheme = rawScheme.toLowerCase();
    const hostPort = authority.slice(authority.lastIndexOf("@") + 1);
    const parts = /^(\[[^\]]*\]|[^:]*)(?::(\d*))?$/.exec(hostPort);
    if (parts === null) return null;
    const host = parts[1] ?? "";
    if (scheme === "file") {
      let path = rest.replace(/[?#].*$/s, "");
      try {
        path = decodeURIComponent(path);
      } catch {
        // Keep the raw text when it is not valid percent-encoding.
      }
      if (host === "" || host.toLowerCase() === "localhost")
        return path === "" ? null : { kind: "local", path: resolve(base, path) };
      return network("file:" + host, parts[2] ?? "", remotePath(rest));
    }
    return network(host, parts[2] ?? "", remotePath(rest), scheme);
  }
  // scp form: [user@]host:path, where the part before ":" has no slash.
  const scp = /^[^/]*@([^/:@]+):(.*)$/s.exec(raw) ?? /^([^/:@]+):(.*)$/s.exec(raw);
  if (scp !== null && !raw.startsWith(".")) {
    return network(scp[scp.length - 2] ?? "", "", remotePath(scp[scp.length - 1] ?? ""), "ssh");
  }
  return { kind: "local", path: isAbsolute(raw) ? raw : resolve(base, raw) };
};

const notGit = () =>
  new FriendsError({
    code: "invalid",
    message:
      "Project notes need a Git checkout. Run this inside a Git repository (and make sure Git is installed).",
  });

const sha256 = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");

/**
 * A local remote that is itself a repository shares that repository's identity, so a local
 * clone, the original checkout and its worktrees agree. Chains stop after a few hops.
 */
const repositoryLabel = (
  env: Env,
  dir: string,
  depth: number,
  open: () => Database,
): string | null => {
  const common = line(git(env, dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
  const commonReal = common === null ? null : real(common);
  if (commonReal === null) return null;
  // The raw value: `git remote get-url` would apply insteadOf rewrites.
  const raw = line(git(env, dir, ["config", "--get", "remote.origin.url"]))?.trim() ?? "";
  if (raw === "") return `local:${commonReal}`;
  // A relative origin is read from the repository's main checkout (or a bare repository's own
  // directory), never from the linked worktree at hand, so every worktree gets one identity.
  const remote = parseRemote(raw, commonReal);
  if (remote === null)
    throw new FriendsError({
      code: "invalid",
      message:
        "The origin remote of this repository has no usable credential-free address, so notes cannot be tied to it.",
    });
  if (remote.kind === "network") return remote.label;
  const path =
    isAbsolute(raw) || raw.startsWith("file://")
      ? remote.path
      : resolve(relativeBase(env, dir, commonReal, open), raw);
  const target = real(path);
  if (target !== null && depth < 5) {
    const linked = repositoryLabel(env, target, depth + 1, open);
    if (linked !== null) return linked;
  }
  return `local:${target ?? path}`;
};

// Git lists the metadata directory as the first worktree for --separate-git-dir.
// Remember the main checkout only when it has proved its identity. Recheck it
// before resolving a relative path from a linked worktree in a later process.
function relativeBase(env: Env, dir: string, common: string, open: () => Database): string {
  if (line(git(env, dir, ["rev-parse", "--is-bare-repository"])) === "true") return common;
  // A separate metadata directory may also be named .git. A name alone
  // cannot establish which checkout owns a relative URL.
  const isMain = (path: string) => {
    const gitDir = line(git(env, path, ["rev-parse", "--absolute-git-dir"]));
    return (
      !!gitDir &&
      real(gitDir) === common &&
      line(git(env, path, ["rev-parse", "--show-toplevel"])) === path
    );
  };
  const db = open();
  db.run(
    "CREATE TABLE IF NOT EXISTS project_roots(common TEXT PRIMARY KEY, root TEXT NOT NULL) STRICT",
  );
  if (isMain(dir)) {
    db.run(
      "INSERT INTO project_roots VALUES(?,?) ON CONFLICT(common) DO UPDATE SET root=excluded.root WHERE root<>excluded.root",
      [common, dir],
    );
    return dir;
  }
  const remembered = db
    .query<{ root: string }, [string]>("SELECT root FROM project_roots WHERE common=?")
    .get(common);
  if (remembered && isAbsolute(remembered.root) && isMain(remembered.root)) return remembered.root;
  throw new FriendsError({
    code: "blocked",
    message:
      "Run 'gettomo notes' in the main checkout once to resolve its relative origin, or configure an absolute origin.",
  });
}

const resolveProject = (env: Env, cwd: string, open: () => Database): ProjectRef => {
  const top = line(git(env, cwd, ["rev-parse", "--show-toplevel"]));
  if (!top) throw notGit();
  const label = repositoryLabel(env, top, 0, open);
  if (label === null) throw notGit();
  return { id: sha256(label).slice(0, 32), label };
};

// Detects accidental or hand-made changes to a row. This is not an access control.
const integrity = (
  id: number,
  project: string,
  text: string,
  createdAt: string,
  updatedAt: string,
): string => sha256(JSON.stringify([id, project, text, createdAt, updatedAt]));

const str = (row: Row, key: string): string => {
  const value = row[key];
  if (typeof value !== "string") throw new Error(`column ${key} is not text`);
  return value;
};

const toNote = (row: Row): ProjectNote => {
  const id = row["id"];
  if (typeof id !== "number" || !Number.isInteger(id))
    throw new Error("column id is not an integer");
  const note = {
    id,
    project: str(row, "project"),
    text: str(row, "text"),
    createdAt: str(row, "created_at"),
    updatedAt: str(row, "updated_at"),
  };
  const sum = integrity(id, note.project, note.text, note.createdAt, note.updatedAt);
  if (str(row, "integrity") !== sum) throw new Error("integrity check failed");
  return note;
};

/** Carries a refusal to touch an unreadable database through synchronous helpers. */
class Unreadable extends Error {}

const isBusy = (error: unknown): boolean => {
  const code = String((error as { code?: unknown }).code ?? "");
  return (
    code.startsWith("SQLITE_BUSY") ||
    code.startsWith("SQLITE_LOCKED") ||
    /database is (locked|busy)/i.test((error as Error).message ?? "")
  );
};

const verify = (handle: Database): void => {
  let version: number;
  let tables: Array<string>;
  let columns = "";
  try {
    // One snapshot, so a concurrent first initialization cannot fall between the reads.
    [version, tables, columns] = handle
      .transaction(() => {
        const v = (handle.query("PRAGMA user_version").get() as { user_version: number })
          .user_version;
        const names = (
          handle
            .query(
              "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
            )
            .all() as Array<{ name: string }>
        ).map((t) => t.name);
        const info = handle.query("PRAGMA table_info(notes)").all() as Array<{
          name: string;
          type: string;
          notnull: number;
          pk: number;
        }>;
        return [
          v,
          names,
          info.map((c) => `${c.name}:${c.type}:${c.notnull}:${c.pk}`).join(","),
        ] as const;
      })
      .deferred();
  } catch (error) {
    // Contention is not damage: let the caller report a retryable storage error.
    if (isBusy(error)) throw error;
    throw new Unreadable((error as Error).message);
  }
  if (version > NOTES_VERSION) {
    throw new Unreadable(`schema version ${version} is newer than supported ${NOTES_VERSION}`);
  }
  if (version === 0 && tables.length > 0) throw new Unreadable("not a project notes database");
  if (
    version === NOTES_VERSION &&
    (tables.some((t) => t !== "notes" && t !== "project_roots") || columns !== COLUMNS)
  ) {
    throw new Unreadable("the notes table is missing or has an unexpected shape");
  }
};

const notFound = (id: number) =>
  new FriendsError({
    code: "not-found",
    message: `no note #${id} in this project. Run 'gettomo notes' to list notes.`,
  });

/** The row of this project, or not-found. Another project's id is never revealed. */
const rowOf = (handle: Database, project: string, id: number): Row => {
  const row = handle.query("SELECT * FROM notes WHERE id = ?").get(id) as Row | null;
  if (row === null || row["project"] !== project) throw notFound(id);
  return row;
};

const readNote = (row: Row): ProjectNote => {
  try {
    return toNote(row);
  } catch (error) {
    throw new FriendsError({
      code: "blocked",
      message: `note #${String(row["id"])} is unreadable (${(error as Error).message}). It was left unchanged; remove it to repair.`,
    });
  }
};

/** Trimmed text, or the error for an empty or oversized note. */
const checkText = (text: string): Effect.Effect<string, FriendsError> => {
  const trimmed = text.trim();
  if (trimmed === "") {
    return Effect.fail(new FriendsError({ code: "usage", message: "A note cannot be empty." }));
  }
  if ([...trimmed].length > MAX_TEXT) {
    return Effect.fail(
      new FriendsError({
        code: "invalid",
        message: `A note can hold at most ${MAX_TEXT} characters.`,
      }),
    );
  }
  return Effect.succeed(trimmed);
};

/**
 * Per-project notes in one private SQLite file. An existing file that is not this schema,
 * is newer, is not a database or is readable by others is never modified.
 */
export const makeProjectNotes = (
  file: string,
  env: Readonly<Record<string, string | undefined>>,
): NotesShape & { close(): void } => {
  let db: Database | null = null;

  const blockedError = (reason: string) =>
    new FriendsError({
      code: "blocked",
      message: `the notes database ${file} is unusable (${reason}). It was left unchanged; notes are blocked until it is restored or moved aside.`,
    });

  const open = (): Database => {
    if (db !== null) return db;
    if (!existsSync(file)) {
      // Create the file 0600 first; SQLite gives its -wal and -shm files the same mode.
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      try {
        writeFileSync(file, "", { flag: "wx", mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    const info = lstatSync(file);
    if (!info.isFile()) throw new Unreadable("it is not a regular file");
    if ((info.mode & 0o077) !== 0) {
      throw new Unreadable(
        `it is accessible to other users (mode ${(info.mode & 0o777).toString(8)}); run chmod 600`,
      );
    }
    let handle: Database;
    try {
      handle = new Database(file, { create: false, readwrite: true, strict: true });
    } catch (error) {
      throw new Unreadable((error as Error).message);
    }
    try {
      handle.run("PRAGMA busy_timeout = 5000");
      verify(handle);
      // SQLite does not wait on busy_timeout while switching journal modes; retry that switch.
      for (let deadline = Date.now() + 5000; ; ) {
        try {
          if (
            (handle.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode !==
            "wal"
          )
            handle.run("PRAGMA journal_mode = WAL");
          break;
        } catch (error) {
          if (!isBusy(error) || Date.now() >= deadline) throw error;
          Bun.sleepSync(20);
        }
      }
      handle
        .transaction(() => {
          const version = (handle.query("PRAGMA user_version").get() as { user_version: number })
            .user_version;
          if (version === 0) {
            handle.run(SCHEMA);
            handle.run(`PRAGMA user_version = ${NOTES_VERSION}`);
          }
        })
        .immediate();
    } catch (error) {
      handle.close();
      throw error;
    }
    db = handle;
    return handle;
  };

  const use = <A>(action: string, body: (handle: Database) => A): Effect.Effect<A, FriendsError> =>
    Effect.suspend(() => {
      try {
        return Effect.succeed(body(open()));
      } catch (error) {
        if (error instanceof FriendsError) return Effect.fail(error);
        if (error instanceof Unreadable) return Effect.fail(blockedError(error.message));
        return Effect.fail(
          new FriendsError({
            code: "storage",
            message: `cannot ${action}: ${(error as Error).message}`,
          }),
        );
      }
    });

  return {
    location: file,
    close: () => {
      db?.close();
      db = null;
    },
    project: (cwd) =>
      Effect.try({
        try: () => resolveProject(env, cwd, open),
        catch: (error) =>
          error instanceof FriendsError
            ? error
            : blockedError("could not resolve the project identity"),
      }),
    list: (project) =>
      use("list notes", (handle) =>
        (
          handle
            .query("SELECT * FROM notes WHERE project = ? ORDER BY id")
            .all(project) as Array<Row>
        ).map((row): NoteEntry => {
          try {
            return { _tag: "Note", note: toNote(row) };
          } catch (error) {
            return {
              _tag: "UnreadableNote",
              id: typeof row["id"] === "number" ? row["id"] : 0,
              problem: (error as Error).message,
            };
          }
        }),
      ),
    get: (project, id) => use(`read note #${id}`, (handle) => readNote(rowOf(handle, project, id))),
    add: (project, text, now) =>
      Effect.flatMap(checkText(text), (clean) =>
        use("add the note", (handle) =>
          handle
            .transaction(() => {
              // The checksum covers the id, so it is filled in once SQLite has assigned it.
              const { id } = handle
                .query(
                  `INSERT INTO notes (project, text, created_at, updated_at, integrity)
                   VALUES (?, ?, ?, ?, '') RETURNING id`,
                )
                .get(project, clean, now, now) as { id: number };
              handle
                .query("UPDATE notes SET integrity = ? WHERE id = ?")
                .run(integrity(id, project, clean, now, now), id);
              return readNote(rowOf(handle, project, id));
            })
            .immediate(),
        ),
      ),
    update: (project, id, text, now) =>
      Effect.flatMap(checkText(text), (clean) =>
        use(`update note #${id}`, (handle) =>
          handle
            .transaction(() => {
              // An unreadable row is never overwritten: reading it first fails with `blocked`.
              const current = readNote(rowOf(handle, project, id));
              handle
                .query(
                  "UPDATE notes SET text = ?, updated_at = ?, integrity = ? WHERE id = ? AND project = ?",
                )
                .run(
                  clean,
                  now,
                  integrity(id, project, clean, current.createdAt, now),
                  id,
                  project,
                );
              return readNote(rowOf(handle, project, id));
            })
            .immediate(),
        ),
      ),
    remove: (project, id) =>
      use(`remove note #${id}`, (handle) =>
        handle
          .transaction(() => {
            // Works on unreadable rows too: removal is the owner's repair.
            rowOf(handle, project, id);
            handle.query("DELETE FROM notes WHERE id = ? AND project = ?").run(id, project);
          })
          .immediate(),
      ),
  };
};

// Setup checks the entire home, including notes belonging to other projects.
export const inspectProjectNotes = (file: string): Effect.Effect<void, FriendsError> =>
  Effect.try({
    try: () => {
      const info = lstatSync(file);
      if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error("Insecure notes file");
      const handle = new Database(file, { readonly: true, strict: true });
      try {
        handle.run("PRAGMA busy_timeout = 5000");
        handle
          .transaction(() => {
            verify(handle);
            const version = handle
              .query<{ user_version: number }, []>("PRAGMA user_version")
              .get()!.user_version;
            if (version === 0) return;
            for (const row of handle.query<Row, []>("SELECT * FROM notes").all()) toNote(row);
          })
          .deferred();
      } finally {
        handle.close();
      }
    },
    catch: () =>
      new FriendsError({ code: "blocked", message: "Unreadable projects.db or note records." }),
  });
