// Only the repository name crosses the chat boundary. Never follow URLs from
// a PR, a Link header, or a redirect. This reader has no ambient Git credentials.
export function repository(input: string) {
  const name = input.trim();
  return /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_.-]{1,100}$/.test(name) &&
    !/\/\.{1,2}$/.test(name)
    ? name
    : undefined;
}
type Head = { number: number; head: string; base: string; branch: string; invalidated?: boolean };
export type Snapshot = { repo: string; heads: Head[]; pages: string[]; limited: boolean };
type Read = (url: string, options: RequestInit) => Promise<Response>;
const tier = { candidate: "🟢 Candidate", review: "🟡 Review", hold: "🔴 Hold" } as const;
type Item = { group: (typeof tier)[keyof typeof tier]; text: string };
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
const failures = new Set([
  "failure",
  "error",
  "cancelled",
  "timed_out",
  "action_required",
  "startup_failure",
]);
function checks(runs: unknown, combined: unknown, sha: string, partial: boolean) {
  const r = record(runs),
    c = record(combined),
    list = r["check_runs"],
    statuses = c["statuses"];
  // A verified failure is conclusive even if the other source is missing.
  // A pass needs both sources, complete and pinned to the same commit.
  if (
    (c["sha"] === sha && (c["state"] === "failure" || c["state"] === "error")) ||
    (Array.isArray(list) &&
      list.some((item) => {
        const run = record(item);
        return (
          run["head_sha"] === sha &&
          run["status"] === "completed" &&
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
  const results = list.map((item) =>
    record(item)["status"] === "completed" ? record(item)["conclusion"] : "pending",
  );
  if (statuses.length) results.push(c["state"]);
  if (!results.length) return "No CI evidence";
  return results.every((v) => v === "success") ? "CI passed" : "CI incomplete";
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
export async function review(
  repo: string,
  previous: Snapshot | undefined,
  expires: number,
  read: Read = fetch,
  binding?: { check?: () => Promise<boolean>; active: () => boolean },
): Promise<Snapshot> {
  if (
    !repo ||
    repository(repo) !== repo ||
    !Number.isFinite(expires) ||
    Date.now() >= expires ||
    (previous && previous.repo !== repo)
  )
    throw Error("Invalid scope");
  const deadline = Math.min(expires, Date.now() + 60000);
  let exhausted = false;
  let limited = previous?.limited ?? false;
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
        if (path.startsWith("pulls?")) limited = true;
        else if (onPartial) onPartial();
        else return null;
      }
      return await res.json();
    } catch {
      return null;
    }
  }
  const heads = previous?.heads.map((head) => ({ ...head })) ?? [];
  if (!previous) {
    const open = await get("pulls?state=open&per_page=100");
    if (!Array.isArray(open) || open.length > 100) throw Error("Cannot list PRs");
    heads.push(...open.map((row) => pin(row, repo)));
  }
  const rules = new Map<string, string>();
  const items: Item[] = [];
  for (const expected of heads) {
    const { number, head, branch, base } = expected;
    const id = "#" + number + " · " + head.slice(0, 8);
    if (expected.invalidated) {
      items.push({ group: tier.hold, text: id + " · Revision changed. Start a new review." });
      continue;
    }
    const path = "pulls/" + number;
    const p = record(await get(path));
    if (!p["number"]) {
      items.push({ group: tier.review, text: id + " · Details unavailable" });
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
        group: tier.hold,
        text: id + " · Revision or target changed. Start a new review.",
      });
      continue;
    }
    const key = branch + "@" + base;
    if (!rules.has(key)) {
      let policy = "Branch rules unverified";
      if (
        /^[a-zA-Z0-9_./-]+$/.test(branch) &&
        branch.split("/").every((part) => part && part !== "." && part !== "..")
      ) {
        const ref = encodeURIComponent(branch);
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
        items.push({ group: tier.review, text: id + " · Final revision unverified" });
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
      group: hold ? tier.hold : candidate ? tier.candidate : tier.review,
      text: id + " · " + title + "\n" + reason + [ci, votes, merge, policy].join(" · "),
    });
  }
  if (Date.now() >= expires) throw Error("Expired");
  const ordered = Object.values(tier).flatMap((group) =>
    items.filter((item) => item.group === group),
  );
  const pages: string[] = [];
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
    const rows = ordered.slice(i, i + 5).map((item) => item.group + " · " + item.text);
    pages.push(
      [
        header,
        ...rows,
        "Metadata only. Code, local tests and conflicts between PRs remain unverified." +
          (exhausted ? " GitHub rate limit reached." : ""),
      ].join("\n\n"),
    );
  }
  return { repo, heads, pages, limited };
}
