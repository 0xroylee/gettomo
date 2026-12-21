import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FriendsError } from "@uragentfriends/core";
import { Effect } from "effect";
import { makeProjectNotes } from "../src/project-notes.ts";

const temp = () => realpathSync(mkdtempSync(join(tmpdir(), "friends-notes-")));
const run = <A>(effect: Effect.Effect<A, FriendsError>) => Effect.runPromise(effect);
const code = <A>(effect: Effect.Effect<A, FriendsError>) =>
  Effect.runPromise(Effect.flip(effect)).then((error) => error.code);

const env = { PATH: process.env["PATH"] };
const NOW = "2026-01-01T00:00:00Z";

/** Real Git with no inherited location or user configuration. */
const git = (cwd: string, ...args: Array<string>) => {
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  ) as Record<string, string>;
  const result = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    {
      cwd,
      env: { ...clean, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
};

const repo = (origin?: string) => {
  const dir = join(temp(), "repo");
  mkdirSync(dir);
  git(dir, "init", "-q");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  if (origin !== undefined) git(dir, "remote", "add", "origin", origin);
  return dir;
};

const open = (home = temp()) => {
  const file = join(home, "projects.db");
  return { file, notes: makeProjectNotes(file, env) };
};

const snapshot = (file: string) => {
  const dir = join(file, "..");
  return {
    names: readdirSync(dir).toSorted(),
    bytes: readFileSync(file).toString("hex"),
    mode: statSync(file).mode & 0o777,
  };
};

describe("project identity", () => {
  test("a repository, its worktree and a second clone with the same origin share an id", async () => {
    const url = "https://github.com/acme/widget.git";
    const first = repo(url);
    const worktree = join(temp(), "wt");
    git(first, "worktree", "add", "-q", "--detach", worktree);
    const second = repo(url);
    const other = repo("https://github.com/acme/other.git");
    const { notes } = open();
    const a = await run(notes.project(first));
    expect(a.label).toBe("github.com/acme/widget");
    expect(a.id).toMatch(/^[0-9a-f]{32}$/);
    expect(a.id).toBe(new Bun.CryptoHasher("sha256").update(a.label).digest("hex").slice(0, 32));
    expect(await run(notes.project(worktree))).toEqual(a);
    expect(await run(notes.project(second))).toEqual(a);
    expect((await run(notes.project(other))).id).not.toBe(a.id);
    notes.close();
  });

  test("real clones of one local origin share an id, also through file://", async () => {
    const root = temp();
    const bare = join(root, "origin.git");
    git(root, "init", "-q", "--bare", bare);
    git(root, "clone", "-q", bare, join(root, "one"));
    git(root, "clone", "-q", `file://${bare}`, join(root, "two"));
    const { notes } = open();
    const one = await run(notes.project(join(root, "one")));
    expect(one.label).toBe(`local:${bare}`);
    expect(await run(notes.project(join(root, "two")))).toEqual(one);
    notes.close();
  });

  test("a local clone, the original checkout and its worktree share an id", async () => {
    const original = repo();
    const worktree = join(temp(), "wt");
    git(original, "worktree", "add", "-q", "--detach", worktree);
    const clone = join(temp(), "clone");
    git(original, "clone", "-q", original, clone);
    const { notes } = open();
    const a = await run(notes.project(original));
    expect(a.label).toBe(`local:${join(original, ".git")}`);
    expect(await run(notes.project(worktree))).toEqual(a);
    expect(await run(notes.project(clone))).toEqual(a);
    // A clone of a clone of a hosted repository still resolves to the hosted identity.
    const hosted = repo("https://github.com/acme/widget.git");
    const copy = join(temp(), "copy");
    git(hosted, "clone", "-q", hosted, copy);
    expect((await run(notes.project(copy))).label).toBe("github.com/acme/widget");
    notes.close();
  });

  test("a relative local origin gives every worktree the main checkout's identity", async () => {
    // main/repo has origin ../upstream.git. The linked worktree lives under another parent that
    // holds an unrelated ../upstream.git, which a worktree-relative lookup would pick up.
    const parent = temp();
    const upstream = join(parent, "upstream.git");
    git(parent, "init", "-q", "--bare", upstream);
    const main = join(parent, "repo");
    mkdirSync(main);
    git(main, "init", "-q");
    git(main, "commit", "-q", "--allow-empty", "-m", "init");
    git(main, "remote", "add", "origin", "../upstream.git");
    const elsewhere = temp();
    git(elsewhere, "init", "-q", "--bare", join(elsewhere, "upstream.git"));
    const decoy = join(elsewhere, "upstream.git");
    git(decoy, "config", "remote.origin.url", "https://git.example/other/project.git");
    const worktree = join(elsewhere, "wt");
    git(main, "worktree", "add", "-q", "--detach", worktree);
    const { notes } = open();
    const a = await run(notes.project(main));
    expect(a.label).toBe(`local:${realpathSync(upstream)}`);
    expect(await run(notes.project(worktree))).toEqual(a);
    await run(notes.add(a.id, "shared", NOW));
    expect(await run(notes.list((await run(notes.project(worktree))).id))).toHaveLength(1);
  });

  test("separate Git metadata cannot redirect linked worktree notes", async () => {
    const root = temp();
    const main = join(root, "main");
    const separate = join(temp(), "metadata");
    const upstream = join(root, "upstream.git");
    git(root, "init", "-q", "--bare", upstream);
    git(root, "init", "-q", "--separate-git-dir", separate, main);
    git(main, "commit", "-q", "--allow-empty", "-m", "init");
    git(main, "remote", "add", "origin", "../upstream.git");
    const linked = join(temp(), "linked");
    git(main, "worktree", "add", "-q", "--detach", linked);
    const home = temp();
    const { notes } = open(home);
    expect(await code(notes.project(linked))).toBe("blocked");
    const a = await run(notes.project(main));
    expect(a.label).toBe("local:" + realpathSync(upstream));
    await run(notes.add(a.id, "main checkout note", NOW));
    notes.close();
    const next = open(home).notes;
    expect(await run(next.project(linked))).toEqual(a);
    expect(await run(next.list(a.id))).toHaveLength(1);
    next.close();
  });

  test("non-default ports keep projects apart and their notes separate", async () => {
    const one = repo("https://git.example:8443/team/app.git");
    const two = repo("https://git.example:9443/team/app.git");
    const plain = repo("https://git.example:443/team/app.git");
    const { notes } = open();
    const a = await run(notes.project(one));
    const b = await run(notes.project(two));
    expect(a.label).toBe("git.example:8443/team/app");
    expect(b.label).toBe("git.example:9443/team/app");
    expect((await run(notes.project(plain))).label).toBe("git.example/team/app");
    await run(notes.add(a.id, "only for 8443", NOW));
    expect(await run(notes.list(b.id))).toEqual([]);
    expect((await run(notes.list(a.id))).length).toBe(1);
    notes.close();
  });

  test("a file:// URL naming another host is not treated as a local path", async () => {
    const root = temp();
    const { notes } = open();
    const remote = await run(notes.project(repo(`file://fileserver${root}/team/app.git`)));
    expect(remote.label).toBe(`file:fileserver/${root.slice(1)}/team/app`);
    expect(remote.label.startsWith("local:")).toBe(false);
    const local = await run(notes.project(repo(`file://localhost${root}/x.git`)));
    expect(local.label).toBe(`local:${root}/x.git`);
    notes.close();
  });

  test("a URL that could still carry part of a password is refused", async () => {
    const { notes } = open();
    expect(await code(notes.project(repo("https://user:12/34@github.com/acme/widget.git")))).toBe(
      "invalid",
    );
    notes.close();
  });

  test("credentials, queries and fragments never reach the label, id or file", async () => {
    const dir = repo("https://user:s3cr3t-token@GitHub.com:8443/Acme/Widget.git/?x=tok#frag");
    const { file, notes } = open();
    const ref = await run(notes.project(dir));
    expect(ref.label).toBe("github.com:8443/Acme/Widget");
    for (const secret of ["user", "s3cr3t", "token", "tok", "frag", "?"]) {
      expect(ref.label).not.toContain(secret);
    }
    await run(notes.add(ref.id, "hello", NOW));
    notes.close();
    for (const name of readdirSync(join(file, ".."))) {
      const bytes = readFileSync(join(file, "..", name)).toString("latin1");
      expect(bytes).not.toContain("s3cr3t");
      expect(bytes).not.toContain("github.com");
    }
  });

  test("scp, ssh and https forms normalize to the same label and id", async () => {
    const urls = [
      "git@GitHub.com:acme/widget.git",
      "ssh://git@github.com:22/acme/widget.git",
      "ssh://git:secret@GITHUB.COM/acme/widget/",
      "https://github.com/acme/widget",
      "https://tok@github.com/acme/widget.git/",
    ];
    const { notes } = open();
    const refs = [];
    for (const url of urls) refs.push(await run(notes.project(repo(url))));
    for (const ref of refs) expect(ref).toEqual(refs[0]!);
    expect(refs[0]!.label).toBe("github.com/acme/widget");
    notes.close();
  });

  test("the raw origin URL is used, not an insteadOf rewrite", async () => {
    const dir = repo("https://github.com/acme/widget.git");
    git(dir, "config", "url.https://mirror.example/.insteadOf", "https://github.com/");
    const { notes } = open();
    expect((await run(notes.project(dir))).label).toBe("github.com/acme/widget");
    notes.close();
  });

  test("a repository without origin is labelled by its real common Git directory", async () => {
    const dir = repo();
    const worktree = join(temp(), "wt");
    git(dir, "worktree", "add", "-q", "--detach", worktree);
    const { notes } = open();
    const ref = await run(notes.project(dir));
    expect(ref.label).toBe(`local:${realpathSync(join(dir, ".git"))}`);
    expect(await run(notes.project(worktree))).toEqual(ref);
    notes.close();
  });

  test("a directory outside Git, or missing Git, is invalid with no fallback", async () => {
    const { notes } = open();
    const plain = temp();
    expect(await code(notes.project(plain))).toBe("invalid");
    const error = await Effect.runPromise(Effect.flip(notes.project(plain)));
    expect(error.message).toContain("Git");
    const dir = repo("https://github.com/acme/widget.git");
    expect(await code(makeProjectNotes(join(temp(), "p.db"), { PATH: "" }).project(dir))).toBe(
      "invalid",
    );
    notes.close();
  });
});

describe("note storage", () => {
  test("creates a private file and directory", async () => {
    const home = join(temp(), "nested", "home");
    const { file, notes } = open(home);
    await run(notes.add("p1", "hello", NOW));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(home).mode & 0o777).toBe(0o700);
    notes.close();
  });

  test("add, get, update, list and remove are scoped to a project", async () => {
    const { notes } = open();
    const one = await run(notes.add("p1", "  first  ", NOW));
    expect(one).toEqual({
      id: 1,
      project: "p1",
      text: "first",
      createdAt: NOW,
      updatedAt: NOW,
    });
    const other = await run(notes.add("p2", "elsewhere", NOW));
    await run(notes.add("p1", "second", NOW));
    expect(await run(notes.get("p1", one.id))).toEqual(one);

    const later = "2026-02-02T00:00:00Z";
    const changed = await run(notes.update("p1", one.id, " changed ", later));
    expect(changed).toEqual({ ...one, text: "changed", updatedAt: later });
    expect(await run(notes.get("p1", one.id))).toEqual(changed);

    const listed = await run(notes.list("p1"));
    expect(listed.map((entry) => (entry._tag === "Note" ? entry.note.text : "?"))).toEqual([
      "changed",
      "second",
    ]);
    expect((await run(notes.list("none"))).length).toBe(0);

    // Another project's id looks like a missing one and is never changed.
    expect(await code(notes.get("p1", other.id))).toBe("not-found");
    expect(await code(notes.update("p1", other.id, "hijack", NOW))).toBe("not-found");
    expect(await code(notes.remove("p1", other.id))).toBe("not-found");
    expect(await run(notes.get("p2", other.id))).toEqual(other);

    await run(notes.remove("p1", one.id));
    expect(await code(notes.get("p1", one.id))).toBe("not-found");
    expect(await code(notes.remove("p1", one.id))).toBe("not-found");
    notes.close();
  });

  test("empty text is a usage error and long text is invalid", async () => {
    const { notes } = open();
    expect(await code(notes.add("p1", "  \n ", NOW))).toBe("usage");
    expect(await code(notes.add("p1", "x".repeat(2001), NOW))).toBe("invalid");
    expect((await run(notes.add("p1", "x".repeat(2000), NOW))).text.length).toBe(2000);
    expect(await code(notes.update("p1", 1, "", NOW))).toBe("usage");
    expect(await code(notes.update("p1", 1, "y".repeat(2001), NOW))).toBe("invalid");
    notes.close();
  });

  test("a tampered row is listed as unreadable, kept, and repaired only by remove", async () => {
    const { file, notes } = open();
    for (const text of ["a", "b", "c"]) await run(notes.add("p1", text, NOW));
    const raw = new Database(file);
    raw.run("UPDATE notes SET text = 'forged' WHERE id = 2");
    raw.close();

    const listed = await run(notes.list("p1"));
    expect(listed.map((entry) => entry._tag)).toEqual(["Note", "UnreadableNote", "Note"]);
    const bad = listed[1]!;
    expect(bad._tag === "UnreadableNote" && bad.id).toBe(2);
    expect(bad._tag === "UnreadableNote" && bad.problem).toContain("integrity");
    expect(await code(notes.get("p1", 2))).toBe("blocked");
    expect(await code(notes.update("p1", 2, "fix", NOW))).toBe("blocked");
    // Never rewritten.
    const check = new Database(file, { readonly: true });
    expect(
      (check.query("SELECT text FROM notes WHERE id = 2").get() as { text: string }).text,
    ).toBe("forged");
    check.close();
    // Not another project's to remove.
    expect(await code(notes.remove("p2", 2))).toBe("not-found");

    await run(notes.remove("p1", 2));
    expect((await run(notes.list("p1"))).map((entry) => entry._tag)).toEqual(["Note", "Note"]);
    notes.close();
  });

  test("a row with a damaged checksum is unreadable", async () => {
    const { file, notes } = open();
    await run(notes.add("p1", "a", NOW));
    const raw = new Database(file);
    raw.run("UPDATE notes SET integrity = 'not-a-checksum' WHERE id = 1");
    raw.close();
    const [entry] = await run(notes.list("p1"));
    expect(entry?._tag).toBe("UnreadableNote");
    notes.close();
  });

  describe("an unusable existing file blocks every operation and is left unchanged", () => {
    const cases: Array<[string, (file: string) => void]> = [
      [
        "not a database",
        (file) => writeFileSync(file, "this is not sqlite".repeat(100), { mode: 0o600 }),
      ],
      [
        "a foreign database",
        (file) => {
          const raw = new Database(file, { create: true });
          raw.run("CREATE TABLE other (x INTEGER)");
          raw.close();
          chmodSync(file, 0o600);
        },
      ],
      [
        "a newer schema version",
        (file) => {
          const raw = new Database(file, { create: true });
          raw.run("CREATE TABLE notes (x INTEGER)");
          raw.run("PRAGMA user_version = 2");
          raw.close();
          chmodSync(file, 0o600);
        },
      ],
      [
        "a notes table of another shape",
        (file) => {
          const raw = new Database(file, { create: true });
          raw.run("CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT)");
          raw.run("PRAGMA user_version = 1");
          raw.close();
          chmodSync(file, 0o600);
        },
      ],
      [
        "group and other permission bits",
        (file) => {
          const first = makeProjectNotes(file, env);
          Effect.runSync(Effect.orDie(Effect.asVoid(first.list("p1"))));
          first.close();
          chmodSync(file, 0o644);
        },
      ],
    ];
    for (const [name, prepare] of cases) {
      test(name, async () => {
        const { file, notes } = open();
        prepare(file);
        const before = snapshot(file);
        expect(await code(notes.list("p1"))).toBe("blocked");
        expect(await code(notes.get("p1", 1))).toBe("blocked");
        expect(await code(notes.add("p1", "x", NOW))).toBe("blocked");
        expect(await code(notes.update("p1", 1, "x", NOW))).toBe("blocked");
        expect(await code(notes.remove("p1", 1))).toBe("blocked");
        notes.close();
        expect(snapshot(file)).toEqual(before);
      });
    }
  });

  test("a busy database is a retryable storage error", async () => {
    const { file, notes } = open();
    await run(notes.add("p1", "a", NOW));
    const holder = new Database(file);
    holder.run("BEGIN IMMEDIATE");
    try {
      expect(await code(notes.add("p1", "b", NOW))).toBe("storage");
    } finally {
      holder.run("ROLLBACK");
      holder.close();
    }
    expect((await run(notes.add("p1", "b", NOW))).id).toBe(2);
    notes.close();
  }, 20000);
});
