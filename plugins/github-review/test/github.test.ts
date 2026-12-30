import { expect, test } from "bun:test";
import { checkConclusion, checkStatus, review, repository } from "../src/github.ts";
const repo = "octo/example";
const sha = "a".repeat(40);
const base = "b".repeat(40);
const pr = (number: number, head = sha) => ({
  number,
  title: "Improve checks",
  draft: false,
  state: "open",
  head: { sha: head },
  base: { ref: "develop", sha: base, repo: { full_name: repo } },
  mergeable: true,
  mergeable_state: "clean",
});
const limit = () => Date.now() + 600000;
function fake(overrides: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const data: Record<string, unknown> = {
    "pulls?state=open&per_page=100": [pr(1)],
    "pulls/1": pr(1),
    "pulls/1/reviews?per_page=100": [{ user: { id: 7 }, state: "APPROVED", commit_id: sha }],
    ["commits/" + sha + "/check-runs?per_page=100"]: {
      total_count: 1,
      check_runs: [{ head_sha: sha, status: "completed", conclusion: "success" }],
    },
    ["commits/" + sha + "/status?per_page=100"]: { sha, total_count: 0, statuses: [] },
    "branches/develop": { protected: false, commit: { sha: base } },
    "rules/branches/develop": [],
    ...overrides,
  };
  const read = async (url: string, options: RequestInit) => {
    const prefix = "https://api.github.com/repos/" + repo + "/";
    if (
      options.method !== "GET" ||
      options.redirect !== "error" ||
      !url.startsWith(prefix) ||
      options.body
    )
      throw Error("Outside scope");
    const key = url.slice(prefix.length);
    calls.push(key);
    return key in data ? Response.json(data[key]) : Response.json({}, { status: 403 });
  };
  return { calls, read };
}
test("one review reads only fixed paths and refresh pins the first PR, head and base", async () => {
  const { calls, read } = fake();
  const snap = await review(repo, undefined, limit(), read);
  expect(snap.pages[0]).toContain("Candidate");
  expect(snap.pages[0]).toContain("#1");
  expect(snap.pages[0]).toContain("CI passed");
  expect(snap.pages[0]).toContain("1 approval");
  expect(calls).toHaveLength(8);
  const changed = fake({ "pulls/1": pr(1, "d".repeat(40)) });
  const again = await review(repo, snap, limit(), changed.read);
  expect(again.pages[0]).toContain("changed");
  expect(changed.calls).toEqual(["pulls/1"]);
  await expect(review("other/repo", snap, limit(), read)).rejects.toThrow();
  expect(calls).toHaveLength(8);
});
test("PR #166 reports passed and skipped checks in the public review summary", async () => {
  const checks = [
    { name: "changes", conclusion: checkConclusion.success },
    { name: "verify", conclusion: checkConclusion.success },
    { name: "check", conclusion: checkConclusion.success },
    { name: "docs", conclusion: checkConclusion.skipped },
    { name: "core-isolation", conclusion: checkConclusion.skipped },
  ].map((check) => ({ ...check, head_sha: sha, status: checkStatus.completed }));
  const io = fake({
    "pulls?state=open&per_page=100": [pr(166)],
    "pulls/166": pr(166),
    "pulls/166/reviews?per_page=100": [{ user: { id: 7 }, state: "APPROVED", commit_id: sha }],
    ["commits/" + sha + "/check-runs?per_page=100"]: {
      total_count: checks.length,
      check_runs: checks,
    },
    ["commits/" + sha + "/status?per_page=100"]: {
      sha,
      total_count: 0,
      statuses: [],
      state: checkStatus.pending,
    },
  });
  const snap = await review(repo, undefined, limit(), io.read);
  expect(snap.pages[0]).toContain("Review · #166");
  expect(snap.pages[0]).toContain("CI · 3 passed, 2 skipped");
  expect(io.calls.filter((path) => path === "pulls/166")).toHaveLength(1);
});
test("skipped checks stay distinct from passing checks and legacy status", async () => {
  const skipped = {
    head_sha: sha,
    status: checkStatus.completed,
    conclusion: checkConclusion.skipped,
  };
  const legacy = { sha, total_count: 1, statuses: [{ state: checkConclusion.success }] };
  const legacyPassed = { ...legacy, state: checkConclusion.success };
  const legacyPending = {
    ...legacy,
    state: checkStatus.pending,
    statuses: [{ state: checkStatus.pending }],
  };
  for (const [rows, combined, expected] of [
    [[skipped], legacyPassed, "CI · 0 passed, 1 skipped"],
    [[skipped], legacyPending, "CI incomplete"],
    [[skipped, { ...skipped, status: checkStatus.queued }], legacyPassed, "CI incomplete"],
    [[skipped, { ...skipped, conclusion: null }], legacyPassed, "CI incomplete"],
    [[skipped, { ...skipped, head_sha: base }], legacyPassed, "CI unverified"],
    [[skipped], { ...legacyPassed, total_count: 2 }, "CI unverified"],
    [[skipped], null, "CI unverified"],
  ] as const) {
    const io = fake({
      ["commits/" + sha + "/check-runs?per_page=100"]: {
        total_count: rows.length,
        check_runs: rows,
      },
      ["commits/" + sha + "/status?per_page=100"]: combined,
    });
    const snap = await review(repo, undefined, limit(), io.read);
    expect(snap.pages[0]).toContain("Review · #1");
    expect(snap.pages[0]).toContain(expected);
  }
});
test("missing evidence, old approvals, conflicts and rate limits never become candidates", async () => {
  for (const [override, reason] of [
    [{ "rules/branches/develop": null }, "Branch rules unverified"],
    [{ "pulls/1": { ...pr(1), mergeable: false } }, "Conflict"],
    [{ "pulls/1": { ...pr(1), mergeable: null } }, "Mergeability unknown"],
    [{ "pulls/1": { ...pr(1), draft: true } }, "Draft"],
    [
      { "pulls/1/reviews?per_page=100": [{ user: { id: 7 }, state: "APPROVED", commit_id: base }] },
      "No current approval",
    ],
    [
      {
        "pulls/1/reviews?per_page=100": [
          { user: { id: 7 }, state: "CHANGES_REQUESTED", commit_id: sha },
        ],
      },
      "Changes requested",
    ],
    [
      {
        ["commits/" + sha + "/status?per_page=100"]: {
          sha,
          total_count: 1,
          statuses: [{}],
          state: "failure",
        },
      },
      "CI failed",
    ],
    [
      { ["commits/" + sha + "/check-runs?per_page=100"]: { total_count: 1, check_runs: [] } },
      "CI unverified",
    ],
  ] as const) {
    const snap = await review(repo, undefined, limit(), fake(override).read);
    expect(snap.pages[0]).toContain(reason);
    expect(snap.pages[0]).not.toContain("Candidate");
  }
  const io = fake();
  const limited = await review(repo, undefined, limit(), async (url, init) => {
    const response = await io.read(url, init);
    response.headers.set("x-ratelimit-remaining", "0");
    return response;
  });
  expect(limited.pages[0]).toContain("rate limit");
  expect(io.calls).toHaveLength(1);
});
test("a commit moved during a read cancels the candidate and invalidates the snapshot", async () => {
  const io = fake();
  const view = await review(repo, undefined, limit(), async (url, init) => {
    if (url.endsWith("/pulls/1") && io.calls.includes("pulls/1")) return Response.json(pr(1, base));
    return io.read(url, init);
  });
  expect(view.pages[0]).toContain("changed");
  expect(view.pages[0]).not.toContain("Candidate");
});
test("temporary mergeability uncertainty on the same revision allows rechecking", async () => {
  const io = fake();
  const snapshot = await review(repo, undefined, limit(), async (url, init) => {
    if (url.endsWith("/pulls/1") && io.calls.includes("pulls/1"))
      return Response.json({ ...pr(1), mergeable: null, mergeable_state: "unknown" });
    return io.read(url, init);
  });
  expect(snapshot.pages[0]).not.toContain("Candidate");
  const again = await review(repo, snapshot, limit(), fake().read);
  expect(again.pages[0]).toContain("Candidate");
});
test("malformed or expired scope cannot read any endpoint", async () => {
  const { calls, read } = fake();
  for (const name of [
    "https://example.org",
    "a/..",
    "a/b/merge",
    "o/p?state=all",
    "o/p#hash",
    "a/b;env",
    "a/%2e",
    "a/b c",
  ]) {
    expect(repository(name)).toBeUndefined();
    await expect(review(name, undefined, limit(), read)).rejects.toThrow();
  }
  await expect(review(repo, undefined, Date.now() - 1, read)).rejects.toThrow();
  expect(calls).toHaveLength(0);
});
test("a pinned CI failure takes precedence over missing or paginated evidence", async () => {
  const runs = "commits/" + sha + "/check-runs?per_page=100";
  const status = "commits/" + sha + "/status?per_page=100";
  const failed = {
    total_count: 1,
    check_runs: [{ head_sha: sha, status: "completed", conclusion: "failure" }],
  };
  for (const data of [
    { [runs]: failed, [status]: null },
    { [runs]: null, [status]: { sha, state: "failure" } },
    { [runs]: failed },
  ]) {
    const io = fake(data);
    const snap = await review(repo, undefined, limit(), async (url, init) => {
      const res = await io.read(url, init);
      if (url.endsWith(status)) res.headers.set("link", '<next>; rel="next"');
      return res;
    });
    expect(snap.pages[0]).toContain("Hold");
    expect(snap.pages[0]).toContain("CI failed");
  }
  const unrelated = fake({
    [runs]: { ...failed, check_runs: [{ ...failed.check_runs[0], head_sha: base }] },
  });
  expect((await review(repo, undefined, limit(), unrelated.read)).pages[0]).toContain(
    "CI unverified",
  );
});
test("a changed revision stays out of scope even if restored, while sibling PRs refresh", async () => {
  const stable = { "pulls/2": pr(2), "pulls/2/reviews?per_page=100": [] };
  const first = await review(
    repo,
    undefined,
    limit(),
    fake({ ...stable, "pulls?state=open&per_page=100": [pr(1), pr(2)] }).read,
  );
  const changed = await review(
    repo,
    first,
    limit(),
    fake({ ...stable, "pulls/1": pr(1, base) }).read,
  );
  const io = fake(stable);
  const returned = await review(repo, changed, limit(), io.read);
  expect(io.calls).not.toContain("pulls/1");
  expect(io.calls).toContain("pulls/2");
  expect(returned.pages[0]).toContain("Hold · #1");
  expect(returned.pages[0]).toContain("Review · #2");
  expect(returned.pages[0]).not.toContain("Candidate");
});
