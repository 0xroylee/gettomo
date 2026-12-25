import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

// Real credential values and build-machine paths, not the public prefixes the CLI checks for.
const secrets: ReadonlyArray<[string, RegExp]> = [
  ["a Slack token", /\bxox[abposr]-\d+-[A-Za-z0-9-]{8,}/],
  ["a Slack app token", /\bxapp-\d+-[A-Z0-9]+-\d+-[a-f0-9]{16,}/],
  ["a GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40,})/],
  ["an npm token", /\bnpm_[A-Za-z0-9]{36}\b/],
  ["a private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["a home directory path", /\/(?:Users|home)\/[A-Za-z0-9._-]+\/(?!\.\.\.)/],
];
const absoluteFriendPath =
  /(?:^|[\s"'`=(:])\/(?:[^\s"'`/]+\/)*\.(?:agent-friends|gettomo)\/friends\//;

type Run = (command: string, args: string[]) => string;
type Manifest = { name: string; version: string };
type Task = { id: number; status: string; result: string | null };
type TaskEntry = { task: Task };

function audit(run: Run, tarball: string, candidate = true): Manifest {
  const entries = run("tar", ["-tzf", tarball]).replace(/\n$/, "").split("\n").toSorted();
  const command = !candidate && entries.includes("package/friends.js") ? "friends" : "gettomo";
  const bundle = "package/" + command + ".js";
  const expectedFiles = ["package/README.md", bundle, "package/package.json"];
  if (JSON.stringify(entries) !== JSON.stringify(expectedFiles)) {
    throw new Error(
      `${tarball} must contain exactly ${expectedFiles.join(", ")}. Found ${entries.join(", ")}`,
    );
  }
  const types = run("tar", ["-tvzf", tarball]).trimEnd().split("\n");
  if (types.length !== expectedFiles.length || types.some((line) => !line.startsWith("-"))) {
    throw new Error(`${tarball} must contain three regular files`);
  }
  const read = (path: string) => run("tar", ["-xOzf", tarball, path]);
  const pkg = JSON.parse(read("package/package.json")) as Record<string, unknown> | null;
  if (
    pkg?.["name"] !== command ||
    typeof pkg["version"] !== "string" ||
    !pkg["version"] ||
    JSON.stringify(pkg["bin"]) !== JSON.stringify({ [command]: command + ".js" })
  ) {
    throw new Error(
      `${tarball} needs a ${command} manifest with a version and matching executable`,
    );
  }
  for (const key of [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
    "bundleDependencies",
    "bundledDependencies",
    "workspaces",
  ]) {
    if (key in pkg) throw new Error(`${tarball} has forbidden manifest field ${key}`);
  }
  if (/(workspace|file|link):/.test(JSON.stringify(pkg))) {
    throw new Error(`${tarball} has a workspace:, file:, or link: reference in package.json`);
  }
  // Older bundles embedded the workspace manifest; only the candidate must be free of it.
  if (candidate && /"(?:workspace|link):/.test(read(bundle)))
    throw new Error(`${tarball}: gettomo.js embeds a workspace or link dependency reference`);
  for (const path of [bundle, "package/README.md"]) {
    const contents = read(path);
    const found = secrets.find(([, pattern]) => pattern.test(contents));
    if (found || absoluteFriendPath.test(contents)) {
      throw new Error(
        `${tarball}: ${path} contains ${found ? found[0] : "an absolute Friends home path"}`,
      );
    }
  }
  return { name: command, version: pkg["version"] };
}

/**
 * Checks the companion `<name>.json` written by package-cli before anything from the archive
 * runs: name, version, file name, size and SHA-256 must all match. The candidate must have
 * one. A previous package is checked when it has one; legacy packages had none.
 */
function checkDigest(tarball: string, manifest: Manifest, required: boolean) {
  const companion = tarball.replace(/\.tgz$/, ".json");
  if (companion === tarball || !existsSync(companion)) {
    if (required)
      throw new Error(`${tarball} has no companion digest ${companion}; nothing was run`);
    return "no companion digest for the previous package (legacy)";
  }
  const bytes = readFileSync(tarball);
  const meta = JSON.parse(readFileSync(companion, "utf8")) as Record<string, unknown>;
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const expected = {
    name: manifest.name,
    version: manifest.version,
    file: tarball.split("/").at(-1),
    size: bytes.byteLength,
    sha256,
  };
  for (const [key, value] of Object.entries(expected))
    if (meta[key] !== value)
      throw new Error(
        `${companion}: ${key} is ${JSON.stringify(meta[key])}, expected ${JSON.stringify(value)}`,
      );
  return "digest matches " + companion;
}

const runIn = (dir: string, command: string, args: string[], childEnv: NodeJS.ProcessEnv) => {
  const result = spawnSync(command, args, {
    cwd: dir,
    env: childEnv,
    encoding: "utf8",
    timeout: 60_000,
  });
  if (result.error || result.status !== 0)
    throw new Error(
      `${[command, ...args].join(" ")} failed in ${dir}: ${result.stderr || result.error?.message}`,
    );
  return result.stdout;
};

const fingerprint = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

function step<T>(label: string, action: () => T): T {
  try {
    const result = action();
    console.log(`ok ${label}`);
    return result;
  } catch (error) {
    throw new Error(`${label}: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
}

// A rebuild can replace a release while npm is running. Audit and install the same
// private copy, including on the second install after a rollback.
function snapshot(source: string, dir: string) {
  mkdirSync(dir, { mode: 0o700 });
  const dest = join(dir, basename(source));
  copyFileSync(source, dest);
  const metadata = source.replace(/\.tgz$/, ".json");
  if (metadata !== source && existsSync(metadata))
    copyFileSync(metadata, join(dir, basename(metadata)));
  return dest;
}

function verify(candidate: string, priorPath: string | undefined, keep: boolean) {
  const temp = mkdtempSync(join(tmpdir(), "gettomo-verify-"));
  try {
    const cwd = realpathSync(temp);
    for (let parent = cwd; ; parent = dirname(parent)) {
      if (existsSync(join(parent, ".git"))) {
        throw new Error(`Temporary directory is inside a Git checkout: ${cwd}`);
      }
      if (dirname(parent) === parent) break;
    }
    const tarball = snapshot(candidate, join(cwd, "candidate"));
    const previous = priorPath ? snapshot(priorPath, join(cwd, "previous")) : undefined;
    const home = join(cwd, "home");
    mkdirSync(home);
    const userconfig = join(cwd, "npmrc");
    const globalconfig = join(cwd, "global-npmrc");
    writeFileSync(userconfig, "");
    writeFileSync(globalconfig, "");
    // Start with an allowlist so registry credentials and Friends settings cannot leak in.
    const env = { PATH: process.env["PATH"], HOME: home };
    const execute = (command: string, args: string[], childEnv: NodeJS.ProcessEnv): string => {
      const result = spawnSync(command, args, {
        cwd,
        env: childEnv,
        encoding: "utf8",
        timeout: 60_000,
        maxBuffer: 32 * 1024 * 1024,
      });
      const invocation = [command, ...args].join(" ");
      if (result.error) throw new Error(`${invocation}: ${result.error.message}`);
      if (result.status !== 0) {
        const details = [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join("\n");
        throw new Error(
          `${invocation} failed (${result.signal ?? `exit ${result.status}`})${details ? `\n${details}` : ""}`,
        );
      }
      return result.stdout;
    };
    const run: Run = (command, args) => execute(command, args, env);
    const { manifest, older, sha256 } = step("audit", () => {
      const current = audit(run, tarball);
      console.log(checkDigest(tarball, current, true));
      const prior = previous === undefined ? undefined : audit(run, previous, false);
      if (previous !== undefined && prior) console.log(checkDigest(previous, prior, false));
      if (prior && Bun.semver.order(prior.version, current.version) >= 0) {
        throw new Error(`Previous version ${prior.version} must be older than ${current.version}`);
      }
      return {
        manifest: current,
        older: prior,
        sha256: createHash("sha256").update(readFileSync(tarball)).digest("hex"),
      };
    });

    let executable = manifest.name;
    const install = (archive: string, prefix: string) => {
      executable = archive === previous && older ? older.name : manifest.name;
      run("npm", [
        "install",
        "--global",
        "--prefix",
        prefix,
        "--offline",
        "--no-audit",
        "--no-fund",
        "--ignore-scripts",
        "--no-update-notifier",
        "--userconfig",
        userconfig,
        "--globalconfig",
        globalconfig,
        archive,
      ]);
    };
    const cli = (prefix: string, state: string, dir = cwd) => {
      const scenario = state + "-scenario.json";
      writeFileSync(scenario, JSON.stringify({ replies: [{ match: "", text: "pong" }] }));
      return (...args: string[]) =>
        runIn(dir, join(prefix, "bin", executable), args, {
          ...env,
          GETTOMO_HOME: state,
          GETTOMO_RUNTIME: "scripted",
          GETTOMO_SCRIPTED_SCENARIO: scenario,
          FRIENDS_HOME: state,
          FRIENDS_RUNTIME: "scripted",
          FRIENDS_SCRIPTED_SCENARIO: scenario,
        });
    };
    const checkVersion = (runCli: ReturnType<typeof cli>, expected: string) => {
      const actual = runCli("--version").trim();
      if (actual !== expected)
        throw new Error(`Expected version ${expected}, got ${JSON.stringify(actual)}`);
    };
    const ask = (runCli: ReturnType<typeof cli>): Task => {
      const { task } = JSON.parse(runCli("ask", "max", "ping", "--json")) as TaskEntry;
      if (task?.status !== "completed" || task.result !== "pong" || !Number.isInteger(task.id)) {
        throw new Error("gettomo ask max ping must complete with result pong and a task ID");
      }
      return task;
    };
    const createState = (runCli: ReturnType<typeof cli>): Task => {
      runCli("init");
      runCli("create", "max", "--preset", "engineer", "--model", "codex/gpt-6.2-sol");
      return ask(runCli);
    };
    const tasks = (runCli: ReturnType<typeof cli>): TaskEntry[] => {
      const entries: unknown = JSON.parse(runCli("tasks", "--json"));
      if (!Array.isArray(entries)) throw new Error("gettomo tasks --json must return an array");
      return entries;
    };
    const checkSavedTask = (entries: TaskEntry[], saved: Task) => {
      if (!entries.some(({ task }) => task?.id === saved.id && task.result === saved.result)) {
        throw new Error(`gettomo tasks --json is missing saved task ${saved.id} with result pong`);
      }
    };

    const prefix = join(cwd, "prefix");
    step("isolated install", () => install(tarball, prefix));
    step("smoke", () => {
      const runCli = cli(prefix, join(cwd, "state"));
      checkVersion(runCli, manifest.version);
      const saved = createState(runCli);
      const entries = tasks(runCli);
      if (entries.length !== 1) throw new Error(`Expected one task, got ${entries.length}`);
      checkSavedTask(entries, saved);
    });

    if (previous !== undefined && older !== undefined) {
      const upgradePrefix = join(cwd, "upgrade-prefix");
      const state = join(cwd, "upgrade-state");
      const runCli = cli(upgradePrefix, state);
      // A Git checkout for project notes, outside any other repository.
      const project = join(cwd, "project");
      mkdirSync(project);
      const gitEnv = { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
      runIn(project, "git", ["init", "-q"], gitEnv);
      runIn(
        project,
        "git",
        [
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@example.com",
          "commit",
          "-q",
          "--allow-empty",
          "-m",
          "init",
        ],
        gitEnv,
      );
      const inProject = cli(upgradePrefix, state, project);
      const stores = [join(state, "runs.db"), join(state, "projects.db")];
      const backup = join(cwd, "pre-upgrade-state");
      const ledger = join(state, "friends.db");
      const version = () => {
        using db = new Database(ledger, { readonly: true });
        return db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
      };
      const saved = step("upgrade", () => {
        install(previous, upgradePrefix);
        checkVersion(runCli, older.version);
        const previousTask = createState(runCli);
        // Every CLI subprocess has exited, including its SQLite connections.
        cpSync(state, backup, { recursive: true });
        const previousSchema = version();
        install(tarball, upgradePrefix);
        checkVersion(runCli, manifest.version);
        checkSavedTask(tasks(runCli), previousTask);
        runCli("show", "max");
        if (ask(runCli).id === previousTask.id) throw new Error("New ask reused the saved task ID");
        // Data only the new version writes: a queued run and a project note.
        runCli("group", "create", "team", "--lead", "max", "--members", "max");
        inProject("run", "add", "@team", "queued before rollback", "--request-id", "rollback");
        inProject("notes", "add", "kept across rollback");
        return { task: previousTask, previousSchema, digests: stores.map(fingerprint) };
      });
      step("rollback", () => {
        install(previous, upgradePrefix);
        checkVersion(runCli, older.version);
        if (saved.previousSchema < version()) {
          const before = fingerprint(ledger);
          let refused = false;
          try {
            runCli("tasks");
          } catch (error) {
            refused = String(error).includes("newer than supported");
          }
          if (!refused || before !== fingerprint(ledger))
            throw new Error("The previous CLI must refuse the upgraded ledger without changing it");
          const restored = cli(upgradePrefix, backup);
          checkSavedTask(tasks(restored), saved.task);
          ask(restored);
        } else {
          checkSavedTask(tasks(runCli), saved.task);
          ask(runCli);
        }
        // The previous version neither reads nor changes the new stores.
        if (stores.map(fingerprint).join() !== saved.digests.join())
          throw new Error("The previous version changed runs.db or projects.db");
      });
      step("upgrade again", () => {
        install(tarball, upgradePrefix);
        checkVersion(runCli, manifest.version);
        const runs = JSON.parse(inProject("run", "list", "--json")) as unknown[];
        const notes = JSON.parse(inProject("notes", "--json")) as { entries: unknown[] };
        if (runs.length !== 1 || notes.entries.length !== 1)
          throw new Error("The queued run and project note must survive rollback and upgrade");
      });
    }
    return `verified ${manifest.name}@${manifest.version} sha256 ${sha256}`;
  } finally {
    if (keep) console.error(`Kept temporary directory ${temp}`);
    else rmSync(temp, { recursive: true, force: true });
  }
}

try {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { previous: { type: "string" }, keep: { type: "boolean" } },
  });
  const [tarball] = positionals;
  if (!tarball || positionals.length !== 1 || values.previous === "") {
    throw new Error(
      "Usage: bun scripts/verify-release.ts <tarball> [--previous <older.tgz>] [--keep]",
    );
  }
  const previous = values.previous === undefined ? undefined : resolve(values.previous);
  console.log(verify(resolve(tarball), previous, values.keep ?? false));
} catch (error) {
  console.error(`verify-release: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
