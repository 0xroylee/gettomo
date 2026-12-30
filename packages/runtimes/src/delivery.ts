import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Workspace } from "@gettomo/core";
import {
  findExecutable,
  gettomoEnv,
  PRIVATE_DIR_MODE,
  withoutGitLocation,
  writePrivateFileAtomic,
  type Environment,
} from "@gettomo/platform";
import { problem } from "./terminal-host.ts";

/** What the owner asked to publish. Every field that decides the result is in the approval code. */
export interface DeliveryRequest {
  readonly replay?: { onto: string; tree: string } | undefined;
  readonly expectedCommit?: string | undefined;
  /** The invoking worker can require a fresh lease before each GitHub write. */
  readonly beforeWrite?: (() => void) | undefined;
  readonly task: {
    readonly id: number;
    readonly agentId: string;
    readonly friend: string;
    readonly updatedAt: string;
  };
  readonly workspace: Workspace;
  readonly checks: readonly string[];
  readonly base?: string | undefined;
  readonly remote?: string | undefined;
  readonly branch?: string | undefined;
  readonly title?: string | undefined;
  readonly env: Environment;
  /**
   * Private directory for publication evidence. A branch this machine confirmed as pushed is
   * never pushed again once it disappears from the remote.
   */
  readonly evidence?: string | undefined;
}

export interface ChangedFile {
  readonly status: string;
  readonly path: string;
}

export interface PullRequest {
  readonly number: number;
  readonly url: string;
  readonly state: "OPEN" | "CLOSED" | "MERGED";
  readonly headRefOid: string;
  readonly baseRefName: string;
}

export interface DeliveryPreview {
  readonly task: number;
  readonly friend: string;
  /** `owner/name` on github.com. The fetch and push URLs of the remote both resolve to it. */
  readonly repo: string;
  readonly remote: string;
  readonly base: string;
  /** The base branch head the preview saw. Publication refuses if it moved. */
  readonly baseHead: string;
  /** The candidate parent, normally the commit the session started from. */
  readonly from: string;
  readonly branch: string;
  readonly worktree: string;
  readonly source: string;
  readonly tree: string;
  readonly title: string;
  readonly checks: readonly string[];
  readonly files: readonly ChangedFile[];
  /** Changed paths kept out of the delivery. Shown locally only; never published. */
  readonly excluded: readonly { readonly path: string; readonly reason: string }[];
  /** Untracked paths Git ignores in the worktree. Never published; listed so nothing is lost. */
  readonly ignored: readonly string[];
  readonly stat: string;
  /** Current remote state, for information. Publication looks again. */
  readonly remoteBranch: string | null;
  /** A push was started but never confirmed, and neither ref nor PR is visible. */
  readonly unconfirmedCommit?: string;
  readonly pullRequests: readonly PullRequest[];
  readonly approval: string;
}

export interface CheckResult {
  readonly command: string;
  readonly exitCode: number;
  readonly output: string;
}

export interface DeliveryResult {
  readonly preview: DeliveryPreview;
  readonly commit: string;
  readonly checks: readonly CheckResult[];
  readonly push: "created" | "existing";
  readonly pr: PullRequest & { readonly action: "created" | "existing" };
}

const SHA = /^[\da-f]{40}(?:[\da-f]{24})?$/;
const GITHUB =
  /^(?:https:\/\/(?:[^@/\s]+@)?github\.com\/|ssh:\/\/git@github\.com(?::22)?\/|git@github\.com:)([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/;
const PR_STATES = new Set(["OPEN", "CLOSED", "MERGED"]);

interface Ran {
  readonly ok: boolean;
  readonly out: string;
}

const run = (
  env: Environment,
  cwd: string,
  argv: readonly string[],
  extra: Record<string, string> = {},
  timeout = 120_000,
): Ran => {
  try {
    const result = Bun.spawnSync([...argv], {
      cwd,
      env: { ...withoutGitLocation(env), GIT_TERMINAL_PROMPT: "0", ...extra },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout,
    });
    return {
      ok: result.exitCode === 0,
      out: result.stdout.toString(),
    };
  } catch {
    return { ok: false, out: "" };
  }
};

const lines = (text: string) => text.split("\n").filter((line) => line.trim() !== "");
const trimmed = (text: string) => text.replace(/\n$/, "");

const gitBin = (env: Environment) => {
  const bin = findExecutable(env, "git");
  if (!bin) throw problem("unavailable", "Install Git to deliver work. Nothing was published.");
  return bin;
};

const git = (
  env: Environment,
  cwd: string,
  args: readonly string[],
  extra: Record<string, string> = {},
): string => {
  const result = run(env, cwd, [gitBin(env), ...args], extra);
  if (!result.ok) throw problem("failed", `git ${args[0]} failed. Nothing was published.`);
  return result.out;
};

/** Secret-like, private or local-state files are kept out of every delivery. */
export const exclusionReason = (path: string): string | null => {
  if (path.split("/").some((part) => part === ".agent-friends" || part === ".gettomo"))
    return "local GetTomo state";
  const name = path.split("/").at(-1) ?? path;
  if (/^\.env(?:\..+)?$/.test(name) && !/\.(?:example|sample|template)$/.test(name))
    return "environment file";
  if (/\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk)$/i.test(name)) return "key or certificate";
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/.test(name)) return "SSH key";
  if (/^\.(?:npmrc|netrc|pypirc|git-credentials|htpasswd)$/.test(name)) return "credentials file";
  if (/^(?:credentials|secrets?)(?:\.[a-z]+)?$/i.test(name)) return "credentials file";
  if (/(?:^|\/)\.(?:ssh|aws|gnupg)\//.test(path)) return "credentials directory";
  if (/\.(?:db|sqlite|sqlite3)(?:-wal|-shm|-journal)?$/i.test(name)) return "local database";
  if (/^(?:MEMORY\.md|ROLE\.md|friend\.yaml)$/.test(name)) return "private Friend notes";
  return null;
};

/** `owner/name` of a github.com remote URL, or null for any other destination. */
export const githubRepo = (url: string): string | null => {
  const match = GITHUB.exec(url.trim());
  return match ? `${match[1]}/${match[2]}` : null;
};

/**
 * The single github.com repository a remote fetches from and pushes to, after every URL
 * rewrite. Push URLs, rewrites, several URLs or custom transports that point anywhere else
 * refuse delivery. URLs are never echoed, so credentials in them stay private.
 */
const destination = (env: Environment, cwd: string, remote: string): string => {
  const refuse = (why: string): never => {
    throw problem(
      "rejected",
      `Remote ${remote} ${why}. Only one github.com repository is supported as a delivery destination. Nothing was published.`,
    );
  };
  for (const key of ["vcs", "receivepack", "uploadpack", "mirror"])
    if (run(env, cwd, [gitBin(env), "config", "--get-all", `remote.${remote}.${key}`]).ok)
      refuse(`sets remote.${remote}.${key}`);
  const configured = run(env, cwd, [gitBin(env), "config", "--get-all", `remote.${remote}.url`]);
  if (!configured.ok) refuse("does not exist");
  const raw = lines(configured.out);
  if (raw.length !== 1) refuse("has more than one URL");
  const repo = githubRepo(raw[0]!) ?? refuse("is not a GitHub repository");
  for (const [label, args] of [
    ["fetch", ["remote", "get-url", "--all", remote]],
    ["push", ["remote", "get-url", "--push", "--all", remote]],
  ] as const) {
    const resolved = lines(git(env, cwd, args));
    if (resolved.length !== 1) refuse(`has more than one ${label} URL`);
    if (githubRepo(resolved[0]!) !== repo)
      refuse(`resolves its ${label} URL to a different destination`);
  }
  return repo;
};

const refName = (env: Environment, cwd: string, name: string, what: string) => {
  if (
    name.startsWith("-") ||
    !run(env, cwd, [gitBin(env), "check-ref-format", "--branch", name]).ok
  )
    throw problem(
      "invalid",
      `${what} "${name}" is not a valid branch name. Nothing was published.`,
    );
  return name;
};

const remoteHead = (env: Environment, cwd: string, remote: string, branch: string) => {
  const result = run(env, cwd, [
    gitBin(env),
    "ls-remote",
    "--heads",
    remote,
    `refs/heads/${branch}`,
  ]);
  if (!result.ok) throw problem("unavailable", `Cannot reach ${remote}. Nothing was published.`);
  const rows = lines(result.out).filter((row) => row.endsWith(`\trefs/heads/${branch}`));
  if (rows.length > 1 || (rows[0] !== undefined && !SHA.test(rows[0].split("\t")[0] ?? "")))
    throw problem("failed", `${remote} returned unreadable branch data. Nothing was published.`);
  return rows[0]?.split("\t")[0] ?? null;
};

const ghBin = (env: Environment) => {
  const configured = gettomoEnv(env, "GH_BIN");
  const bin = configured?.startsWith("/") ? configured : findExecutable(env, "gh");
  if (!bin)
    throw problem(
      "unavailable",
      "Install and sign in to the GitHub CLI (gh) to open pull requests. Nothing was published.",
    );
  return bin;
};

const malformed = () =>
  problem("blocked", "gh returned unreadable pull request data. Nothing more was published.");

/** Every pull request for the branch. Anything unreadable blocks: nothing is filtered out. */
const pullRequests = (
  env: Environment,
  cwd: string,
  repo: string,
  branch: string,
): PullRequest[] => {
  const result = run(env, cwd, [
    ghBin(env),
    "pr",
    "list",
    "--repo",
    `github.com/${repo}`,
    "--head",
    branch,
    "--state",
    "all",
    "--json",
    "number,url,state,headRefOid,baseRefName",
    "--limit",
    "100",
  ]);
  if (!result.ok)
    throw problem(
      "unavailable",
      `Cannot list pull requests for ${repo}. Nothing more was published.`,
    );
  let rows: unknown;
  try {
    rows = JSON.parse(result.out);
  } catch {
    throw malformed();
  }
  if (!Array.isArray(rows)) throw malformed();
  return rows.map((row: unknown) => {
    const pr = row as Record<string, unknown> | null;
    if (
      typeof pr !== "object" ||
      pr === null ||
      !Number.isSafeInteger(pr["number"]) ||
      (pr["number"] as number) <= 0 ||
      typeof pr["url"] !== "string" ||
      pr["url"].toLowerCase() !== `https://github.com/${repo.toLowerCase()}/pull/${pr["number"]}` ||
      typeof pr["baseRefName"] !== "string" ||
      !pr["baseRefName"].trim() ||
      typeof pr["state"] !== "string" ||
      !PR_STATES.has(pr["state"]) ||
      typeof pr["headRefOid"] !== "string" ||
      !SHA.test(pr["headRefOid"])
    )
      throw malformed();
    return {
      number: pr["number"] as number,
      url: pr["url"],
      baseRefName: pr["baseRefName"],
      state: pr["state"] as PullRequest["state"],
      headRefOid: pr["headRefOid"],
    };
  });
};

const approvalCode = (fields: unknown) =>
  new Bun.CryptoHasher("sha256").update(JSON.stringify(fields)).digest("hex").slice(0, 16);

/**
 * Computes exactly what would be published, without changing the caller's checkout, the
 * session worktree or any remote ref. The approval code covers the content, the destination
 * (remote name, resolved repository, base and its head, branch), the title and the checks.
 */
export function previewDelivery(request: DeliveryRequest): DeliveryPreview {
  const { env, workspace } = request;
  if (!request.checks.length || request.checks.some((check) => !check.trim()))
    throw problem(
      "usage",
      'Name at least one check, for example --check "bun run check". Work is published only after its checks pass.',
    );
  const source = workspace.source;
  const remote = request.remote ?? "origin";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(remote))
    throw problem("invalid", `"${remote}" is not a remote name.`);
  const repo = destination(env, source, remote);
  let base = request.base;
  if (base === undefined) {
    const symref = run(env, source, [gitBin(env), "ls-remote", "--symref", remote, "HEAD"]);
    base = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(symref.out)?.[1];
    if (!base) throw problem("usage", `Cannot find the default branch of ${remote}; pass --base.`);
  }
  refName(env, source, base, "Base");
  const branch = refName(
    env,
    source,
    request.branch ?? `gettomo/task-${request.task.id}`,
    "Branch",
  );
  if (!branch.startsWith("gettomo/"))
    throw problem(
      "invalid",
      `Delivery branches live under gettomo/, for example gettomo/task-${request.task.id}. Existing branches are never overwritten.`,
    );
  const baseHead = remoteHead(env, source, remote, base);
  if (!baseHead)
    throw problem("not-found", `${remote} has no branch ${base}. Nothing was published.`);
  // Objects only: an empty --refmap stops the remote-tracking ref update, and FETCH_HEAD is
  // not written, so the caller's repository keeps every ref it had.
  git(env, source, [
    "fetch",
    "--no-tags",
    "--quiet",
    "--no-write-fetch-head",
    "--refmap=",
    remote,
    `refs/heads/${base}`,
  ]);
  if (!run(env, source, [gitBin(env), "cat-file", "-e", `${baseHead}^{commit}`]).ok)
    throw problem(
      "conflict",
      `${remote}/${base} moved while it was read. Try again. Nothing was published.`,
    );
  let from = workspace.base;
  if (!run(env, source, [gitBin(env), "merge-base", "--is-ancestor", from, baseHead]).ok)
    throw problem(
      "conflict",
      `The session started from ${from.slice(0, 12)}, which is not on ${remote}/${base}. A pull request would carry unpublished commits. Nothing was published.`,
    );

  // Stage the worktree's files into a private index. The worktree, its index and every
  // untracked file stay exactly as they are.
  const scratch = mkdtempSync(join(tmpdir(), "gettomo-deliver-"));
  try {
    const index = { GIT_INDEX_FILE: join(scratch, "index") };
    const path = workspace.path;
    git(env, path, ["read-tree", from], index);
    git(env, path, ["add", "--all", "--", "."], index);
    const staged = git(
      env,
      path,
      ["diff", "--cached", "--name-status", "--no-renames", "-z", from],
      index,
    )
      .split("\0")
      .filter(Boolean);
    const excluded: { path: string; reason: string }[] = [];
    for (let i = 0; i + 1 < staged.length; i += 2) {
      const file = staged[i + 1]!;
      const reason = exclusionReason(file);
      if (reason === null) continue;
      excluded.push({ path: file, reason });
      git(env, path, ["reset", "--quiet", from, "--", file], index);
    }
    let tree = trimmed(git(env, path, ["write-tree"], index));
    if (request.replay) {
      if (request.replay.onto !== baseHead || request.replay.tree !== tree)
        throw problem("conflict", "Refresh stopped. The target or original edits changed.");
      // Git's trivial three-way merge in a private index never calls a content
      // merge driver. Any unmerged entry requires a human decision.
      git(env, path, ["read-tree", "-i", "-m", from, tree, baseHead], index);
      const conflicts = git(env, path, ["ls-files", "--unmerged", "-z"], index);
      if (conflicts) {
        const files = new Set(
          conflicts
            .split("\0")
            .filter(Boolean)
            .map((row) => row.slice(row.indexOf("\t") + 1)),
        );
        throw problem(
          "conflict",
          "Refresh conflict in " + JSON.stringify([...files]) + ". Original edits preserved.",
        );
      }
      tree = trimmed(git(env, path, ["write-tree"], index));
      from = baseHead;
    }
    const changed = git(env, path, [
      "diff-tree",
      "-r",
      "--name-status",
      "--no-renames",
      "-z",
      from,
      tree,
    ])
      .split("\0")
      .filter(Boolean);
    const files: ChangedFile[] = [];
    for (let i = 0; i + 1 < changed.length; i += 2)
      files.push({ status: changed[i]!, path: changed[i + 1]! });
    if (!files.length)
      throw problem(
        "conflict",
        `Task #${request.task.id} has no changes to deliver. Nothing was published.`,
      );
    const ignored = git(env, path, [
      "ls-files",
      "--others",
      "--ignored",
      "--exclude-standard",
      "--directory",
      "-z",
    ])
      .split("\0")
      .filter(Boolean);
    const stat = trimmed(git(env, path, ["diff-tree", "--stat", "--no-renames", from, tree]));
    // The task prompt stays private unless the owner chooses a title.
    const title =
      (request.title ?? "").replace(/\s+/g, " ").trim().slice(0, 100) ||
      `Deliver gettomo task #${request.task.id}`;
    const checks = [...request.checks];
    const fields = {
      ...(request.replay ? { replay: request.replay } : {}),
      task: request.task.id,
      agent: request.task.agentId,
      remote,
      repo,
      base,
      baseHead,
      from,
      branch,
      tree,
      title,
      checks,
    };
    const remoteBranch = remoteHead(env, source, remote, branch);
    const prs = pullRequests(env, source, repo, branch);
    const prior =
      !remoteBranch && !prs.length ? readEvidence(request.evidence, repo, branch) : null;
    return {
      task: request.task.id,
      friend: request.task.friend,
      repo,
      remote,
      base,
      baseHead,
      from,
      branch,
      worktree: workspace.path,
      source,
      tree,
      title,
      checks,
      files,
      excluded,
      ignored,
      stat,
      remoteBranch,
      pullRequests: prs,
      ...(prior?.state === "pushing" ? { unconfirmedCommit: prior.commit } : {}),
      approval: approvalCode(fields),
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Binds the exact check commands without publishing them: they can name local paths. */
export const checksDigest = (checks: readonly string[]) =>
  new Bun.CryptoHasher("sha256").update(JSON.stringify(checks)).digest("hex");

/** The commit names the base head and the checks' digest: a different set is a different commit. */
const commitMessage = (preview: DeliveryPreview) =>
  [
    preview.title,
    "",
    `Delivered from gettomo task #${preview.task} by ${preview.friend}.`,
    "",
    `GetTomo-Task: ${preview.task}`,
    `GetTomo-Base: ${preview.base} ${preview.baseHead}`,
    `GetTomo-Checks: ${preview.checks.length} sha256:${checksDigest(preview.checks)}`,
    "",
  ].join("\n");

const prBody = (preview: DeliveryPreview, checks: readonly CheckResult[]) =>
  [
    `Delivered from gettomo task #${preview.task} by ${preview.friend}.`,
    "",
    `Starts from \`${preview.from}\`. Checked against \`${preview.base}\` at \`${preview.baseHead}\`.`,
    "",
    "## Checks",
    "",
    `${checks.length} local check${checks.length === 1 ? "" : "s"} passed on this exact commit (sha256:${checksDigest(preview.checks).slice(0, 16)} of the commands, kept local).`,
    "",
    "## Files",
    "",
    ...preview.files.map((file) => `- ${file.status} \`${file.path}\``),
    "",
    "Opened with `gettomo deliver publish` after local approval. gettomo never merges.",
    "",
  ].join("\n");

function candidateCommit(request: DeliveryRequest, preview: DeliveryPreview) {
  const { env } = request;
  const { source } = preview;
  // The same task, tree, base head, checks and identity always produce the same commit.
  const date = request.task.updatedAt;
  const commit = trimmed(
    git(
      env,
      source,
      ["commit-tree", preview.tree, "-p", preview.from, "-m", commitMessage(preview)],
      {
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_DATE: date,
      },
    ),
  );
  if (!SHA.test(commit))
    throw problem("failed", "Git did not create a commit. Nothing was published.");

  return commit;
}
function checkedCommit(
  env: Environment,
  source: string,
  commit: string,
  commands: readonly string[],
) {
  const checks = runChecks(env, source, commit, commands);
  const failed = checks.find((check) => check.exitCode !== 0);
  if (failed)
    throw problem(
      "failed",
      `Check "${failed.command}" failed with exit ${failed.exitCode}. Nothing more was published.\n${failed.output}`,
    );
  return checks;
}

/** Compare a local reviewed commit with the live destination without fetching. */
export function deliveryTarget(
  env: Environment,
  source: string,
  expected: { repo: string; base: string; commit: string; tree: string },
) {
  const { repo, base, commit, tree } = expected;
  if (!SHA.test(commit) || !SHA.test(tree) || destination(env, source, "origin") !== repo)
    throw problem("conflict", "Invalid delivery destination or commit.");
  refName(env, source, base, "Base");
  const [actual, from, ...other] = trimmed(
    git(env, source, ["show", "-s", "--format=%T %P", commit]),
  ).split(" ");
  if (actual !== tree || !from || !SHA.test(from) || other.length)
    throw problem("conflict", "The reviewed commit must match the tree and have one parent.");
  const baseHead = remoteHead(env, source, "origin", base);
  if (!baseHead) throw problem("not-found", "Cannot find the delivery base.");
  return { from, baseHead };
}

/** Find an approved PR even if the base advanced or the editable session ended. */
export function publishedDelivery(
  env: Environment,
  source: string,
  expected: { repo: string; branch: string; base: string; commit: string; tree: string },
) {
  const { repo, branch, base, commit, tree } = expected;
  if (
    !SHA.test(commit) ||
    !SHA.test(tree) ||
    !branch.startsWith("gettomo/") ||
    destination(env, source, "origin") !== repo
  )
    throw problem("conflict", "The saved publication destination or commit is invalid.");
  refName(env, source, branch, "Branch");
  const prs = pullRequests(env, source, repo, branch);
  if (!prs.length) return null;
  const [pr] = prs;
  if (
    !pr ||
    prs.length !== 1 ||
    pr.state !== "OPEN" ||
    pr.baseRefName !== base ||
    pr.headRefOid !== commit ||
    remoteHead(env, source, "origin", branch) !== commit ||
    trimmed(git(env, source, ["rev-parse", "--verify", commit + "^{tree}"])) !== tree
  )
    throw problem("conflict", "The existing pull request does not match the reviewed candidate.");
  return pr;
}

/** Run the publisher's checks on its exact candidate without touching remote refs. */
export function verifyDelivery(request: DeliveryRequest, includeRecord = false) {
  const preview = previewDelivery(request);
  const commit = candidateCommit(request, preview);
  const checks = checkedCommit(request.env, preview.source, commit, preview.checks);
  return {
    preview,
    commit,
    checks,
    ...(includeRecord ? { deliveryRecord: prBody(preview, checks) } : {}),
  };
}

/**
 * Publishes the previewed change after recomputing it. It reconciles existing pull requests
 * and the branch before writing anything, runs every check on the exact commit in a disposable
 * worktree, confirms the destination again, then pushes one new branch and opens or reconciles
 * one pull request. Repeating it after a lost acknowledgement finds the same branch and pull
 * request and never publishes twice.
 */
export function publishDelivery(
  request: DeliveryRequest,
  approval: string,
  proposal?: { title: string; body: string },
): DeliveryResult {
  const preview = previewDelivery(request);
  if (approval !== preview.approval)
    throw problem(
      "conflict",
      `The change, its destination or its checks differ from the approved preview (approved ${approval}, now ${preview.approval}). Run 'gettomo deliver preview ${preview.task}' again. Nothing was published.`,
    );
  const { env } = request;
  const { source, remote, repo, branch, base } = preview;
  const commit = candidateCommit(request, preview);
  if (request.expectedCommit !== undefined && request.expectedCommit !== commit)
    throw problem("conflict", "The candidate commit changed after review. Nothing was published.");
  const reconcile = () => {
    const rows = pullRequests(env, source, repo, branch);
    const open = rows.filter((row) => row.state === "OPEN");
    if (
      open.length > 1 ||
      (open[0] && (open[0].headRefOid !== commit || open[0].baseRefName !== base))
    )
      throw problem(
        "conflict",
        `Pull request #${open[0]!.number} for ${branch} has a different head or base. It was not changed. Choose another --branch.`,
      );
    const closed = rows.find((row) => row.state !== "OPEN");
    if (!open[0] && closed)
      throw problem(
        "conflict",
        `Pull request #${closed.number} for ${branch} is ${closed.state.toLowerCase()}. It is not reopened or replaced; choose another --branch. Nothing was published.`,
      );
    const head = remoteHead(env, source, remote, branch);
    if (head !== null && head !== commit)
      throw problem(
        "conflict",
        `${remote}/${branch} already exists at ${head.slice(0, 12)} with different content or checks. It was not changed. Choose another --branch.`,
      );
    return { pr: open[0] ?? null, head };
  };

  const before = reconcile();
  // A lost acknowledgement leaves the same evidence as an interrupted push.
  // A missing branch might have been deleted, so require a new destination.
  const recorded = readEvidence(request.evidence, repo, branch);
  if (before.head === null && recorded)
    throw problem(
      "conflict",
      `${branch} was targeted by an earlier push and is absent from ${repo}. It is not recreated; choose another --branch. Nothing was published.`,
    );
  // Checks always run on the exact commit before any remote write, including on a repeat.
  const checks = checkedCommit(env, source, commit, preview.checks);
  // The guarded caller approves the PR copy separately from the commit title.
  const record = prBody(preview, checks);
  if (proposal && (!request.beforeWrite || !proposal.body.endsWith(record)))
    throw problem("conflict", "The proposed pull request lacks the verified delivery record.");
  // Checks run code with access to this repository's configuration: confirm the destination again.
  if (destination(env, source, remote) !== repo)
    throw problem("rejected", `Remote ${remote} changed during the checks. Nothing was published.`);
  const now = reconcile();
  if (now.head !== before.head || now.pr?.number !== before.pr?.number)
    throw problem(
      "conflict",
      `${branch} changed on ${repo} during the checks. Nothing more was published.`,
    );
  // The approval covers the base head: a moved base needs a new preview.
  const baseMoved = () => {
    const head = remoteHead(env, source, remote, base);
    if (head !== preview.baseHead)
      throw problem(
        "conflict",
        `${remote}/${base} moved from ${preview.baseHead.slice(0, 12)} to ${head?.slice(0, 12) ?? "nothing"} after approval. Run 'gettomo deliver preview ${preview.task}' again. Nothing more was published.`,
      );
  };
  baseMoved();

  if (now.head === null) {
    request.beforeWrite?.();
    writeEvidence(request.evidence, { repo, branch, commit, state: "pushing" });
    // The lease requires the branch to be absent: an existing branch is never overwritten.
    const pushed = run(env, source, [
      gitBin(env),
      "push",
      "--porcelain",
      "--no-verify",
      `--force-with-lease=refs/heads/${branch}:`,
      remote,
      `${commit}:refs/heads/${branch}`,
    ]);
    const after = remoteHead(env, source, remote, branch);
    if (after !== commit)
      throw problem(
        pushed.ok ? "uncertain" : "failed",
        `Pushing ${branch} ${pushed.ok ? "could not be confirmed" : "failed"}. Run the same publish command again to reconcile.`,
      );
  }
  writeEvidence(request.evidence, { repo, branch, commit, state: "pushed" });
  const push = now.head === null ? "created" : "existing";
  if (now.pr) return { preview, commit, checks, push, pr: { ...now.pr, action: "existing" } };
  baseMoved();

  const scratch = mkdtempSync(join(tmpdir(), "gettomo-pr-"));
  try {
    const file = join(scratch, "body.md");
    writeFileSync(file, proposal?.body ?? record);
    // gh creates from a branch name. Push confirmation alone cannot prove
    // the branch still points at the reviewed commit after the base lookup.
    if (
      destination(env, source, remote) !== repo ||
      remoteHead(env, source, remote, branch) !== commit
    )
      throw problem(
        "conflict",
        "The published branch changed. Inspect the remote before opening a pull request.",
      );
    request.beforeWrite?.();
    const created = run(env, source, [
      ghBin(env),
      "pr",
      "create",
      "--repo",
      `github.com/${repo}`,
      "--base",
      base,
      "--head",
      branch,
      "--title",
      proposal?.title ?? preview.title,
      "--body-file",
      file,
    ]);
    // Confirm by lookup. GitHub allows one open pull request per head and base.
    const confirmed = reconcile().pr;
    if (confirmed)
      return {
        preview,
        commit,
        checks,
        push,
        pr: { ...confirmed, action: created.ok ? "created" : "existing" },
      };
    throw problem(
      created.ok ? "uncertain" : "failed",
      `${created.ok ? "The pull request could not be confirmed" : "gh could not open the pull request"}. ${branch} is pushed; run the same publish command again to reconcile.`,
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

interface Evidence {
  readonly repo: string;
  readonly branch: string;
  readonly commit: string;
  readonly state: "pushing" | "pushed";
}

const evidencePath = (dir: string, repo: string, branch: string) =>
  join(dir, `${new Bun.CryptoHasher("sha256").update(`${repo}\0${branch}`).digest("hex")}.json`);

const readEvidence = (dir: string | undefined, repo: string, branch: string): Evidence | null => {
  if (!dir) return null;
  let text: string;
  try {
    text = readFileSync(evidencePath(dir, repo, branch), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw problem(
      "blocked",
      "Delivery evidence is unreadable. It was kept. Nothing was published.",
    );
  }
  try {
    const value = JSON.parse(text) as Evidence;
    if (
      value.repo === repo &&
      value.branch === branch &&
      SHA.test(value.commit) &&
      (value.state === "pushing" || value.state === "pushed")
    )
      return value;
  } catch {}
  throw problem("blocked", "Delivery evidence is unreadable. It was kept. Nothing was published.");
};

const writeEvidence = (dir: string | undefined, evidence: Evidence) => {
  if (!dir) return;
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  const path = evidencePath(dir, evidence.repo, evidence.branch);
  writePrivateFileAtomic(path, JSON.stringify(evidence));
};

/** Runs each check in a disposable worktree of the exact commit, then removes it. */
function runChecks(env: Environment, source: string, commit: string, checks: readonly string[]) {
  const scratch = mkdtempSync(join(tmpdir(), "gettomo-checks-"));
  const tree = join(scratch, "tree");
  const results: CheckResult[] = [];
  try {
    git(env, source, [
      "-c",
      "core.hooksPath=/dev/null",
      "worktree",
      "add",
      "--detach",
      "--quiet",
      tree,
      commit,
    ]);
    for (const command of checks) {
      const result = Bun.spawnSync(["/bin/sh", "-c", command], {
        cwd: tree,
        env: withoutGitLocation(env),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 3_600_000,
      });
      const output = (result.stdout.toString() + result.stderr.toString()).slice(-2000);
      if (result.exitCode === null || result.signalCode)
        throw problem("failed", "Check interrupted. Inspect the local check environment.");
      results.push({ command, exitCode: result.exitCode, output });
      if (result.exitCode !== 0) break;
    }
    return results;
  } finally {
    run(env, source, [gitBin(env), "worktree", "remove", "--force", tree]);
    run(env, source, [gitBin(env), "worktree", "prune"]);
    rmSync(scratch, { recursive: true, force: true });
  }
}
