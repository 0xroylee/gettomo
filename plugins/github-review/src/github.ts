// Only the repository name crosses the chat boundary. Never follow URLs from
// a PR, a Link header, or a redirect. This reader has no ambient Git credentials.
export function repository(input: string) {
  const name = input.trim();
  return /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_.-]{1,100}$/.test(name) &&
    !/\/\.{1,2}$/.test(name)
    ? name
    : undefined;
}
type Head = {
  number: number;
  head: string;
  base: string;
  branch: string;
  merge?: string;
  invalidated?: boolean;
};
export type Snapshot = {
  repo: string;
  heads: Head[];
  pages: string[];
  pageNumbers: number[][];
  limited: boolean;
};
type Read = (url: string, options: RequestInit) => Promise<Response>;
const tier = { candidate: "🟢 Candidate", review: "🟡 Review", hold: "🔴 Hold" } as const;
type Item = { number: number; group: (typeof tier)[keyof typeof tier]; text: string };
const record = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const hash = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{40}$/.test(v);
function pin(value: unknown, repo: string): Head {
  const p = record(value),
    number = p["number"],
    head = record(p["head"])["sha"],
    dest = record(p["base"]);
  const base = dest["sha"],
    branch = dest["ref"],
    target = record(dest["repo"])["full_name"];
  if (
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    !hash(head) ||
    !hash(base) ||
    typeof target !== "string" ||
    target.toLowerCase() !== repo.toLowerCase() ||
    typeof branch !== "string" ||
    !branch
  )
    throw Error("Invalid PR");
  return { number, head, base, branch };
}
export const checkStatus = {
  completed: "completed",
  queued: "queued",
  inProgress: "in_progress",
  pending: "pending",
  requested: "requested",
  waiting: "waiting",
} as const;
export type CheckStatus = (typeof checkStatus)[keyof typeof checkStatus];
export const checkConclusion = {
  success: "success",
  failure: "failure",
  cancelled: "cancelled",
  skipped: "skipped",
  timedOut: "timed_out",
  neutral: "neutral",
  error: "error",
  actionRequired: "action_required",
  startupFailure: "startup_failure",
} as const;
export type CheckConclusion = (typeof checkConclusion)[keyof typeof checkConclusion];
const failures = new Set<string>([
  checkConclusion.failure,
  checkConclusion.error,
  checkConclusion.cancelled,
  checkConclusion.timedOut,
  checkConclusion.actionRequired,
  checkConclusion.startupFailure,
]);
function checks(runs: unknown, combined: unknown, sha: string, partial: boolean) {
  const r = record(runs),
    c = record(combined),
    list = r["check_runs"],
    statuses = c["statuses"];
  // A verified failure is conclusive even if the other source is missing.
  // A pass needs both sources, complete and pinned to the same commit.
  if (
    (c["sha"] === sha &&
      (c["state"] === checkConclusion.failure || c["state"] === checkConclusion.error)) ||
    (Array.isArray(list) &&
      list.some((item) => {
        const run = record(item);
        return (
          run["head_sha"] === sha &&
          run["status"] === checkStatus.completed &&
          failures.has(String(run["conclusion"]))
        );
      }))
  )
    return "CI failed";
  if (
    partial ||
    !Array.isArray(list) ||
    !Array.isArray(statuses) ||
    r["total_count"] !== list.length ||
    c["total_count"] !== statuses.length ||
    c["sha"] !== sha ||
    list.some((row) => record(row)["head_sha"] !== sha)
  )
    return "CI unverified";
  if (!list.length && !statuses.length) return "No CI evidence";
  if (statuses.length && c["state"] !== checkConclusion.success) return "CI incomplete";
  const results = list.map((item) => outcome(record(item)));
  const passed = results.filter((result) => result === checkConclusion.success).length;
  if (passed === results.length) return "CI passed";
  const skipped = results.filter((result) => result === checkConclusion.skipped).length;
  if (passed + skipped === results.length) return `CI · ${passed} passed, ${skipped} skipped`;
  return "CI incomplete";
}
function reviews(value: unknown, sha: string) {
  if (!Array.isArray(value) || value.length >= 100) return "Reviews unverified";
  const votes = new Map<number, string>();
  for (const entry of value) {
    const row = record(entry),
      id = record(row["user"])["id"],
      vote = row["state"];
    if (typeof id !== "number" || typeof vote !== "string") return "Reviews unverified";
    if (vote === "CHANGES_REQUESTED") votes.set(id, vote);
    else if (vote === "APPROVED" && row["commit_id"] === sha) votes.set(id, vote);
    else if (vote === "DISMISSED") votes.delete(id);
  }
  if ([...votes.values()].includes("CHANGES_REQUESTED")) return "Changes requested";
  return votes.size
    ? votes.size + " approval" + (votes.size === 1 ? "" : "s")
    : "No current approval";
}
type Binding = { check?: () => Promise<boolean>; active: () => boolean };
function reader(repo: string, expires: number, read: Read, binding?: Binding) {
  if (!repo || repository(repo) !== repo || !Number.isFinite(expires) || Date.now() >= expires)
    throw Error("Invalid scope");
  const deadline = Math.min(expires, Date.now() + 60000);
  let exhausted = false;
  async function get(path: string, onPartial?: () => void): Promise<unknown> {
    if (exhausted || Date.now() >= deadline) return null;
    if (binding?.check && !(await binding.check())) throw Error("Review disabled");
    const left = deadline - Date.now();
    if (left <= 0) return null;
    // Recheck synchronously after the asynchronous receipt, immediately before dispatch.
    if (binding && !binding.active()) throw Error("Review disabled");
    try {
      const res = await read("https://api.github.com/repos/" + repo + "/" + path, {
        method: "GET",
        redirect: "error",
        credentials: "omit",
        headers: { Accept: "application/vnd.github+json", "User-Agent": "GetTomo-GitHub-Review" },
        signal: AbortSignal.timeout(Math.min(left, 10000)),
      });
      if (
        res.status === 429 ||
        res.headers.get("x-ratelimit-remaining") === "0" ||
        res.headers.has("retry-after")
      )
        exhausted = true;
      if (!res.ok) return null;
      if (res.headers.get("link")?.includes('rel="next"')) {
        if (onPartial) onPartial();
        else return null;
      }
      return await res.json();
    } catch {
      return null;
    }
  }
  return {
    get,
    get exhausted() {
      return exhausted;
    },
    get timedOut() {
      return Date.now() >= deadline;
    },
  };
}

function branchRef(branch: string) {
  return /^[a-zA-Z0-9_./-]+$/.test(branch) &&
    branch.split("/").every((part) => part && part !== "." && part !== "..")
    ? encodeURIComponent(branch)
    : undefined;
}
function mergeSha(p: Record<string, unknown>) {
  const sha = p["merge_commit_sha"];
  return p["mergeable"] === true && hash(sha) ? sha : undefined;
}
export async function review(
  repo: string,
  previous: Snapshot | undefined,
  expires: number,
  read: Read = fetch,
  binding?: Binding,
): Promise<Snapshot> {
  if (previous && previous.repo !== repo) throw Error("Invalid scope");
  const scan = reader(repo, expires, read, binding);
  const { get } = scan;
  let limited = previous?.limited ?? false;
  const heads = previous?.heads.map((head) => ({ ...head })) ?? [];
  if (!previous) {
    const open = await get("pulls?state=open&per_page=100", () => {
      limited = true;
    });
    if (!Array.isArray(open) || open.length > 100) throw Error("Cannot list PRs");
    heads.push(...open.map((row) => pin(row, repo)));
  }
  const rules = new Map<string, string>();
  const items: Item[] = [];
  for (const expected of heads) {
    const { number, head, branch, base } = expected;
    const id = "#" + number + " · " + head.slice(0, 8);
    if (expected.invalidated) {
      items.push({
        number,
        group: tier.hold,
        text: id + " · Revision changed. Start a new review.",
      });
      continue;
    }
    const path = "pulls/" + number;
    const p = record(await get(path));
    if (!p["number"]) {
      items.push({ number, group: tier.review, text: id + " · Details unavailable" });
      continue;
    }
    const current = pin(p, repo);
    if (
      p["state"] !== "open" ||
      current.number !== number ||
      current.head !== head ||
      current.base !== base ||
      current.branch !== branch
    ) {
      expected.invalidated = true;
      items.push({
        number,
        group: tier.hold,
        text: id + " · Revision or target changed. Start a new review.",
      });
      continue;
    }
    const mergeCommit = mergeSha(p);
    if (mergeCommit) expected.merge = mergeCommit;
    else delete expected.merge;
    const key = branch + "@" + base;
    if (!rules.has(key)) {
      let policy = "Branch rules unverified";
      const ref = branchRef(branch);
      if (ref) {
        const info = record(await get("branches/" + ref));
        const applied = await get("rules/branches/" + ref);
        if (record(info["commit"])["sha"] === base && Array.isArray(applied)) {
          if (info["protected"] === false && !applied.length) policy = "No visible branch rules";
          else if (applied.length || info["protected"] === true)
            policy = "Verify branch restrictions";
        }
      }
      rules.set(key, policy);
    }
    const policy = rules.get(key)!;
    const votes = reviews(await get(path + "/reviews?per_page=100"), head);
    let partial = false;
    const markPartial = () => {
      partial = true;
    };
    const runs = await get("commits/" + head + "/check-runs?per_page=100", markPartial);
    const combined = await get("commits/" + head + "/status?per_page=100", markPartial);
    const ci = checks(runs, combined, head, partial);
    const merge =
      p["mergeable"] === false
        ? "Conflict"
        : p["mergeable"] === true
          ? "No conflict"
          : "Mergeability unknown";
    const hold =
      p["draft"] === true ||
      merge === "Conflict" ||
      ci === "CI failed" ||
      votes === "Changes requested" ||
      p["mergeable_state"] === "blocked";
    const candidate =
      p["draft"] === false &&
      merge === "No conflict" &&
      p["mergeable_state"] === "clean" &&
      ci === "CI passed" &&
      /^\d+ approval/.test(votes) &&
      policy === "No visible branch rules";
    if (candidate) {
      const final = record(await get(path));
      if (!final["number"]) {
        items.push({ number, group: tier.review, text: id + " · Final revision unverified" });
        continue;
      }
      const verified = pin(final, repo);
      if (
        verified.head !== head ||
        verified.base !== base ||
        verified.number !== number ||
        verified.branch !== branch ||
        final["state"] !== "open"
      ) {
        expected.invalidated = true;
        items.push({
          number,
          group: tier.hold,
          text: id + " · Revision or status changed. Start a new review.",
        });
        continue;
      }
      if (
        final["draft"] !== false ||
        final["mergeable"] !== true ||
        final["mergeable_state"] !== "clean"
      ) {
        const blocked =
          final["draft"] === true ||
          final["mergeable"] === false ||
          final["mergeable_state"] === "blocked";
        items.push({
          number,
          group: blocked ? tier.hold : tier.review,
          text: id + " · Merge status changed. Refresh to recheck.",
        });
        continue;
      }
    }
    const reason =
      p["draft"] === true ? "Draft · " : p["mergeable_state"] === "blocked" ? "Blocked · " : "";
    const title = String(p["title"] ?? "")
      .replace(/[\p{Cc}\p{Cf}@<>\s]+/gu, " ")
      .trim()
      .slice(0, 64);
    items.push({
      number,
      group: hold ? tier.hold : candidate ? tier.candidate : tier.review,
      text: id + " · " + title + "\n" + reason + [ci, votes, merge, policy].join(" · "),
    });
  }
  if (Date.now() >= expires) throw Error("Expired");
  const ordered = Object.values(tier).flatMap((group) =>
    items.filter((item) => item.group === group),
  );
  const pages: string[] = [];
  const pageNumbers: number[][] = [];
  if (!ordered.length) pages.push("No open PRs.");
  for (let i = 0; i < ordered.length; i += 5) {
    const count = ordered.length;
    const header =
      (limited ? "First 100 only" : count + " open at start") +
      " · " +
      (i + 1) +
      "–" +
      Math.min(count, i + 5) +
      " of " +
      count;
    const batch = ordered.slice(i, i + 5);
    pageNumbers.push(batch.map((item) => item.number));
    const rows = batch.map((item) => item.group + " · " + item.text);
    pages.push(
      [
        header,
        ...rows,
        "Metadata only. Code, local tests and conflicts between PRs remain unverified." +
          (scan.exhausted ? " GitHub rate limit reached." : ""),
      ].join("\n\n"),
    );
  }
  return { repo, heads, pages, pageNumbers, limited };
}

const positive = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;
function entries(value: unknown, field: string, markPartial?: () => void) {
  const r = record(value),
    rows = r[field];
  if (!Array.isArray(rows) || rows.length > 100) return;
  if (r["total_count"] !== rows.length) {
    if (!markPartial) return;
    markPartial();
  }
  return rows.map(record);
}
const knownStatuses = Object.values(checkStatus);
const conclusions = Object.values(checkConclusion);
const unknownResult = "unknown";
function outcome(
  row: Record<string, unknown>,
): CheckConclusion | typeof checkStatus.pending | typeof unknownResult {
  const status = knownStatuses.find((value) => value === row["status"]);
  if (!status) return unknownResult;
  if (status !== checkStatus.completed) return checkStatus.pending;
  return conclusions.find((value) => value === row["conclusion"]) ?? unknownResult;
}
// Only describe one run. Never combine workflows, jobs or attempts to infer a suite.
function latest(value: unknown, repo: string, p: Head) {
  const rows = entries(value, "workflow_runs");
  if (!rows?.length) return;
  // Multiple PRs may share a commit. An empty association is only a
  // fallback when no run explicitly identifies this PR.
  const linked = [],
    unlinked = [];
  for (const row of rows) {
    const prs = row["pull_requests"];
    if (!Array.isArray(prs)) return;
    if (!prs.length) unlinked.push(row);
    else if (prs.some((pr) => record(pr)["number"] === p.number)) linked.push(row);
    else if (!prs.every((pr) => positive(record(pr)["number"]))) return;
  }
  const runs = [];
  for (const r of linked.length ? linked : unlinked) {
    const id = r["id"],
      attempt = r["run_attempt"],
      workflow = r["workflow_id"],
      path = r["path"],
      created = r["created_at"],
      started = r["run_started_at"],
      prs = r["pull_requests"];
    const owner = record(r["repository"])["full_name"];
    if (
      !positive(id) ||
      !positive(attempt) ||
      !positive(workflow) ||
      typeof path !== "string" ||
      !path ||
      typeof created !== "string" ||
      !Number.isFinite(Date.parse(created)) ||
      typeof owner !== "string" ||
      owner.toLowerCase() !== repo.toLowerCase() ||
      r["head_sha"] !== p.head ||
      r["event"] !== "pull_request" ||
      !Array.isArray(prs)
    )
      return;
    const pr = record(prs[0]),
      base = record(pr["base"]);
    if (
      prs.length &&
      (prs.length !== 1 ||
        pr["number"] !== p.number ||
        record(pr["head"])["sha"] !== p.head ||
        base["ref"] !== p.branch ||
        base["sha"] !== p.base)
    )
      return;
    // created_at is the original run time, even after reruns. Only
    // the first attempt (including a queued run) can use it as fallback.
    const time = started ?? (attempt === 1 ? created : undefined);
    if (
      typeof time !== "string" ||
      !Number.isFinite(Date.parse(time)) ||
      Date.parse(time) < Date.parse(created)
    )
      return;
    runs.push({
      id,
      attempt,
      workflow,
      path,
      started: Date.parse(time),
      associated: prs.length === 1,
      result: outcome(r),
    });
  }
  const [first, second] = runs.toSorted((a, b) => b.started - a.started);
  return first?.started === second?.started ? undefined : first;
}
// Slack renders only our links as Markdown. Quote display labels as literal
// code and strip mention, control, link and code delimiters.
function literal(name: unknown) {
  if (typeof name !== "string") return;
  const clean = name
    .replace(/[\p{Cc}\p{Cf}`@<>|:/\\\s]+/gu, " ")
    .trim()
    .slice(0, 70);
  return clean ? "`" + clean + "`" : undefined;
}
function observations(
  value: unknown,
  run: NonNullable<ReturnType<typeof latest>>,
  repo: string,
  head: string,
  partial: boolean,
) {
  const jobs = entries(value, "jobs", () => {
    partial = true;
  });
  const lines: { priority: number; text: string }[] = [];
  const ids = new Set<number>();
  let incomplete = partial || !jobs?.length;
  for (const j of jobs ?? []) {
    const id = j["id"],
      job = literal(j["name"]),
      steps = j["steps"];
    if (
      !positive(id) ||
      !job ||
      ids.has(id) ||
      j["run_id"] !== run.id ||
      j["run_attempt"] !== run.attempt ||
      j["head_sha"] !== head ||
      !Array.isArray(steps)
    ) {
      incomplete = true;
      continue;
    }
    ids.add(id);
    const numbers = new Set<number>();
    for (const s of steps.map(record)) {
      const n = s["number"],
        label = literal(s["name"]);
      if (!positive(n) || numbers.has(n) || !label) {
        incomplete = true;
        continue;
      }
      numbers.add(n);
      const result = outcome(s),
        jobResult = outcome(j);
      const status =
        result === checkConclusion.failure
          ? "Step failed"
          : result === checkConclusion.success &&
              jobResult === checkConclusion.success &&
              run.result === checkConclusion.success
            ? "Step passed"
            : result === checkConclusion.success
              ? "Step reported success"
              : "Step " + result;
      const url = `https://github.com/${repo}/actions/runs/${run.id}/job/${id}#step:${n}:1`;
      // Prioritize salient labels for display only. They cannot prove what ran.
      const priority =
        result === checkConclusion.failure
          ? 0
          : /\b(?:tests?|checks?|verify|slack|chromium|e2e)\b/i.test(label)
            ? 1
            : 2;
      lines.push({
        priority,
        text: `[${status} · ${n}](${url}) ${label}\n${job} · job ${jobResult}`,
      });
    }
  }
  return {
    lines: lines
      .filter((line) => !incomplete || line.priority === 0)
      .toSorted((a, b) => a.priority - b.priority),
    incomplete,
  };
}
const changed = "Revision or target changed. Start a new review.";
export async function evidence(
  snapshot: Snapshot,
  number: number,
  expires: number,
  read: Read = fetch,
  binding?: Binding,
): Promise<string> {
  const { repo } = snapshot;
  const p = snapshot.heads.find((row) => row.number === number);
  if (!p || p.invalidated || !positive(number) || !hash(p.head) || !hash(p.base)) return changed;
  const scan = reader(repo, expires, read, binding);
  const unavailable = () =>
    scan.exhausted
      ? "Unverified · GitHub rate limit reached."
      : scan.timedOut
        ? "Unverified · Review timed out."
        : "Unverified · Latest PR run or association unavailable.";
  const path = "actions/runs?event=pull_request&head_sha=" + p.head + "&per_page=100";
  const run = latest(await scan.get(path), repo, p);
  if (!run) return unavailable();
  let partial = false;
  const jobs = await scan.get(
    "actions/runs/" + run.id + "/attempts/" + run.attempt + "/jobs?per_page=100",
    () => {
      partial = true;
    },
  );
  const merge = hash(p.merge) ? record(await scan.get("git/commits/" + p.merge)) : {};
  const last = latest(await scan.get(path), repo, p);

  const final = record(await scan.get("pulls/" + number));
  if (final["number"] !== undefined) {
    const current = pin(final, repo);
    if (
      final["state"] !== "open" ||
      current.number !== number ||
      current.head !== p.head ||
      current.base !== p.base ||
      current.branch !== p.branch
    ) {
      p.invalidated = true;
      return changed;
    }
  }
  if (last && JSON.stringify(last) !== JSON.stringify(run))
    return "Unverified · Latest run or attempt changed.";
  const { lines, incomplete } = observations(
    jobs,
    run,
    repo,
    p.head,
    partial || !last || !final["number"],
  );
  if (!last && !lines.length) return unavailable();
  const ref = branchRef(p.branch);
  const branch = ref ? record(await scan.get("branches/" + ref)) : {};
  if (scan.timedOut) return unavailable();
  const tip = record(branch["commit"])["sha"];
  const parents = merge["parents"];
  const notes = [
    `Head ${p.head.slice(0, 8)} · base ${p.base.slice(0, 8)} · ${new Date().toISOString()}`,
  ];
  if (!final["number"]) notes.push("PR revision unverified.");
  if (!run.associated) notes.push("PR association unverified.");
  if (!hash(tip) || branch["name"] !== p.branch) notes.push("Branch tip unavailable.");
  else
    notes.push(
      (tip !== p.base ? "Stale base · " : "") + literal(p.branch) + " tip " + tip.slice(0, 8) + ".",
    );
  if (
    !p.merge ||
    mergeSha(final) !== p.merge ||
    merge["sha"] !== p.merge ||
    !Array.isArray(parents)
  )
    notes.push("Merge parents unverified.");
  else if (
    parents.length !== 2 ||
    record(parents[0])["sha"] !== p.base ||
    record(parents[1])["sha"] !== p.head
  )
    notes.push("Merge parents differ from pinned base and head.");
  else notes.push("Merge " + p.merge.slice(0, 8) + " parents match.");
  notes.push("Checkout unverified. Step names do not prove test coverage.");
  if (!last) notes.push("Latest attempt unverified.");
  if (lines.some((line) => /\bsimulated (?:slack|delivery)\b/i.test(line.text)))
    notes.push("Chromium replay unverified by simulated delivery.");
  if (scan.exhausted) notes.push("GitHub rate limit reached.");
  const url = `https://github.com/${repo}/actions/runs/${run.id}/attempts/${run.attempt}`;
  notes.push(`[Run ${run.id} · attempt ${run.attempt}](${url}) · ${run.result}`);
  if (incomplete || !lines.length) notes.push("Job or step details incomplete.");
  let text = notes.join("\n");
  for (const line of lines) {
    if (text.length + line.text.length > 1600) {
      text += "\nMore steps omitted.";
      break;
    }
    text += "\n\n" + line.text;
  }
  return text;
}
