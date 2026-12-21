import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, isAbsolute, resolve, sep } from "node:path";
import { problem, type Environment } from "./terminal-host.ts";

/** A Git worktree owned by one editable session. Recorded only after Git created it. */
export interface WorktreeRecord {
  agent: string;
  host: string;
  path: string;
  /** Real path of the shared Git directory of the source repository. */
  repo: string;
  /** Real path of the caller's checkout. Friends never changes it. */
  source: string;
  base: string;
  /** Device and inode of the directory Git created, so a replacement is detected. */
  identity: string;
  created: number;
}

// Inherited location variables would point Git, or a provider's shell, at the
// caller's repository instead of the session worktree.
const locations = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
];
export function withoutGitLocation<T extends Record<string, string | undefined>>(env: T) {
  const result: Record<string, string | undefined> = { ...env };
  for (const key of locations) delete result[key];
  return result as T;
}

function git(env: Environment, cwd: string, args: string[]) {
  const bin = Bun.which("git", { PATH: env["PATH"] ?? "" });
  if (!bin) throw problem("unavailable", "Install Git to use editable sessions.");
  try {
    const run = Bun.spawnSync([bin, ...args], {
      cwd,
      env: withoutGitLocation({ ...env }),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    return run.exitCode === 0 ? run.stdout.toString() : null;
  } catch {
    return null;
  }
}
// Git ends each value with one newline. Paths may otherwise contain spaces.
const line = (output: string | null | undefined) =>
  output?.endsWith("\n") ? output.slice(0, -1) : (output ?? null);
const real = (path: string | null | undefined) => {
  if (!path) return null;
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
};
const within = (parent: string, path: string) => {
  const rel = relative(parent, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
};
const identity = (path: string) => {
  const st = lstatSync(path, { bigint: true });
  return st.isDirectory() ? st.dev + ":" + st.ino : null;
};

/** Resolve the caller's checkout and the commit an editable session starts from. */
export function sourceCheckout(env: Environment, cwd: string) {
  const source = real(line(git(env, cwd, ["rev-parse", "--show-toplevel"])));
  const repo = real(
    line(git(env, cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"])),
  );
  if (!source || !repo)
    throw problem("rejected", "Editable sessions need a Git checkout. Nothing was sent.");
  const base = line(git(env, cwd, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]));
  if (!base || !/^[\da-f]{40}(?:[\da-f]{24})?$/.test(base))
    throw problem(
      "rejected",
      "Editable sessions start from a commit. Commit first. Nothing was sent.",
    );
  return { source, repo, base };
}

/**
 * Add a detached worktree at the recorded commit. Uncommitted changes stay in
 * the caller's checkout, which is never switched. Repository hooks do not run.
 */
export function createWorktree(
  env: Environment,
  home: string,
  agent: string,
  from: ReturnType<typeof sourceCheckout>,
) {
  const parent = join(realpathSync(home), "worktrees");
  // A linked or nested location could put session files inside the caller's checkout.
  if (within(from.source, parent) || within(from.repo, parent) || within(parent, from.source))
    throw problem(
      "rejected",
      "Set FRIENDS_HOME outside the repository to use editable sessions. Nothing was sent.",
    );
  let usable = false;
  try {
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    usable = lstatSync(parent).isDirectory() && realpathSync(parent) === parent;
  } catch {
    usable = false;
  }
  if (!usable) throw problem("rejected", parent + " must be a real directory. Nothing was sent.");
  const path = join(parent, agent);
  let exists = true;
  try {
    lstatSync(path);
  } catch {
    exists = false;
  }
  if (exists)
    throw problem(
      "blocked",
      "Unrecorded directory " + path + " is in the way. Inspect and remove it, then retry.",
    );
  const added = git(env, from.source, [
    "-c",
    "core.hooksPath=/dev/null",
    "worktree",
    "add",
    "--detach",
    "--quiet",
    path,
    from.base,
  ]);
  const id = added === null ? null : identity(path);
  if (!id) throw problem("unavailable", "Git could not create " + path + ". Nothing was sent.");
  return { path, identity: id };
}

/** Refuse a missing, replaced, moved or unregistered worktree. Never repair it. */
export function verifyWorktree(env: Environment, tree: WorktreeRecord) {
  const fail = () =>
    problem(
      "blocked",
      "The session worktree " +
        tree.path +
        " is missing or changed. Nothing was sent. Inspect it with git -C '" +
        tree.source +
        "' worktree list.",
    );
  let id: string | null = null;
  try {
    id = identity(tree.path);
  } catch {
    throw fail();
  }
  if (id !== tree.identity) throw fail();
  const top = real(line(git(env, tree.path, ["rev-parse", "--show-toplevel"])));
  const repo = real(
    line(git(env, tree.path, ["rev-parse", "--path-format=absolute", "--git-common-dir"])),
  );
  if (top !== tree.path || repo !== tree.repo) throw fail();
  // Git reports the directory holding a .git file as the top level, so a
  // copied or linked .git file could borrow another worktree's index and HEAD.
  // Its administrative directory must belong to this repository and point back here.
  const admin = real(line(git(env, tree.path, ["rev-parse", "--absolute-git-dir"])));
  let back: string | null = null;
  try {
    if (!lstatSync(join(tree.path, ".git")).isFile()) throw fail();
    back = line(readFileSync(join(admin ?? "", "gitdir"), "utf8"));
  } catch {
    throw fail();
  }
  if (
    !admin ||
    dirname(admin) !== join(tree.repo, "worktrees") ||
    !back ||
    // Git may record the link relative to the administrative directory.
    real(resolve(admin, back)) !== join(tree.path, ".git")
  )
    throw fail();
  const list = git(env, tree.repo, [
    "--git-dir=" + tree.repo,
    "worktree",
    "list",
    "--porcelain",
    "-z",
  ]);
  if (list === null) throw fail();
  // Records are NUL-terminated fields separated by an empty field.
  const entries = list.split("\0\0").map((entry) => entry.split("\0"));
  const entry = entries.find((fields) => real(fields[0]?.replace(/^worktree /, "")) === tree.path);
  if (!entry || entry.some((field) => field.startsWith("prunable"))) throw fail();
}
