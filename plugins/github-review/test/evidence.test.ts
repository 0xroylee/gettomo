import { expect, test } from "bun:test";
import {
  type CheckConclusion,
  type CheckStatus,
  checkConclusion,
  checkStatus,
  evidence,
  review,
} from "../src/github.ts";

// Selected public REST fields captured on 2026-12-30. The initial PR and
// matching run can both disagree with the last branch read.
const board = [
  {
    number: 1157,
    head: "aa30d305ee18748100ff86d82e6437320416e7fb",
    base: "ea30410e5f3a34af762009becc07ce49f8d81f0a",
    merge: "85919c1585330286b4b7e0458f87a2b9f377abb0",
    parent: "ea30410e5f3a34af762009becc07ce49f8d81f0a",
    runId: 52639344718,
    jobId: 162896969104,
    tip: "ea30410e5f3a34af762009becc07ce49f8d81f0a",
  },
  {
    number: 1182,
    head: "bc61320d9a94a76a37bcae10c82731c8da745368",
    base: "b4e1cbd50fb5b745adf46b29b6fe4d2ae6c6a478",
    merge: "7aca2487f459507b2db32ae17d64e11b3c590744",
    parent: "b4e1cbd50fb5b745adf46b29b6fe4d2ae6c6a478",
    runId: 52559760496,
    jobId: 162623561398,
    tip: "ea30410e5f3a34af762009becc07ce49f8d81f0a",
  },
  {
    number: 1178,
    head: "1d76e28a13375ffc5c0f73f0c25618b4b45c4cbf",
    base: "30dc08edb1d24579f69bbf33ad159eb22a00a239",
    merge: "be36b6f6dd41a9b02eec0b411c5b82c67f1a7bf0",
    parent: "edab5ac4ab392f00f00368b12c33bbaaa1b9eb2e",
    runId: 52358249716,
    jobId: 161943227250,
    tip: "ea30410e5f3a34af762009becc07ce49f8d81f0a",
  },
];
const expires = () => Date.now() + 600000;
async function fixture(row = board[0]!, repo = "vercel/board") {
  const { number, head, base, merge, parent, runId, jobId, tip } = row;
  const repository = { full_name: repo };
  const pr = {
    number,
    state: "open",
    head: { sha: head },
    base: { sha: base, ref: "main", repo: repository },
    merge_commit_sha: merge,
    mergeable: true,
  };
  const passed: { status: CheckStatus; conclusion: CheckConclusion } = {
    status: checkStatus.completed,
    conclusion: checkConclusion.success,
  };
  const run = {
    id: runId,
    workflow_id: 22,
    path: ".github/workflows/check.yml",
    run_attempt: 1,
    event: "pull_request",
    repository,
    head_sha: head,
    pull_requests: [pr],
    created_at: "2026-12-29T23:44:20Z",
    ...passed,
  };
  const step = { name: "Run pnpm check", number: 6, ...passed };
  const job = {
    id: jobId,
    name: "check",
    run_id: runId,
    run_attempt: 1,
    head_sha: head,
    steps: [step],
    ...passed,
  };
  const paths: string[] = [];
  const runs = "actions/runs?event=pull_request&head_sha=" + head + "&per_page=100";
  const jobs = "actions/runs/" + runId + "/attempts/1/jobs?per_page=100";
  const data: Record<string, unknown> = {
    "pulls?state=open&per_page=100": [pr],
    ["pulls/" + number]: pr,
    [runs]: { total_count: 1, workflow_runs: [run] },
    [jobs]: { total_count: 1, jobs: [job] },
    ["git/commits/" + merge]: { sha: merge, parents: [{ sha: parent }, { sha: head }] },
    "branches/main": { name: "main", commit: { sha: tip } },
  };
  const read = async (url: string, init: RequestInit) => {
    const key = url.replace("https://api.github.com/repos/" + repo + "/", "");
    paths.push(key);
    if (
      init.method !== "GET" ||
      init.credentials !== "omit" ||
      init.redirect !== "error" ||
      init.body ||
      new Headers(init.headers).has("authorization")
    )
      throw Error("Unsafe read");
    return Response.json(data[key] ?? null);
  };
  const snap = await review(repo, undefined, expires(), read);
  expect(paths.some((p) => p.startsWith("actions/") || p.startsWith("git/"))).toBe(false);
  paths.length = 0;
  return {
    run,
    step,
    job,
    pr,
    snap,
    data,
    runs,
    jobs,
    paths,
    read,
    show: () => evidence(snap, number, expires(), read),
  };
}
for (const row of board)
  test(
    "Board #" + row.number + " reports an observed step separately from revision proof",
    async () => {
      const f = await fixture(row);
      const result = await f.show();
      expect(f.paths).toEqual([
        f.runs,
        f.jobs,
        "git/commits/" + row.merge,
        f.runs,
        "pulls/" + row.number,
        "branches/main",
      ]);
      expect(result).toContain("Step passed");
      expect(result).toContain("Run pnpm check");
      expect(result).toContain(
        "https://github.com/vercel/board/actions/runs/" +
          row.runId +
          "/job/" +
          row.jobId +
          "#step:6:1",
      );
      expect(result).toContain("Checkout unverified");
      expect(result.includes("Stale base")).toBe(row.base !== row.tip);
      expect(result.includes("Merge parents differ")).toBe(row.parent !== row.base);
      expect(result).not.toMatch(/already covered|skip this|rerun/i);
    },
  );
test("latest cancelled attempt cannot inherit a pass and explicit step failures remain visible", async () => {
  const f = await fixture();
  f.run.conclusion = f.job.conclusion = checkConclusion.cancelled;
  expect(await f.show()).toContain(checkConclusion.cancelled);
  expect(await f.show()).not.toContain("Step passed");
  f.job.conclusion = f.run.conclusion = checkConclusion.failure;
  expect(await f.show()).not.toContain("Step failed");
  f.step.conclusion = checkConclusion.failure;
  delete f.data["branches/main"];
  expect(await f.show()).toContain("Step failed");
});
test("changed pins discard evidence and remove the PR from subsequent reads", async () => {
  const f = await fixture();
  f.data["pulls/1157"] = { ...f.pr, base: { ...f.pr.base, ref: "other" } };
  const result = await f.show();
  expect(result).toContain("Start a new review");
  expect(result).not.toContain("Step passed");
  expect(f.snap.heads[0]?.invalidated).toBe(true);
  const size = f.paths.length;
  await f.show();
  expect(f.paths.length).toBe(size);
});
test("only the latest attempt can provide evidence, even if an older attempt passed", async () => {
  const f = await fixture();
  const next = {
    ...f.run,
    id: f.run.id + 1,
    created_at: "2026-12-30T01:00:00Z",
    status: checkStatus.queued,
    conclusion: null,
  };
  f.data[f.runs] = { total_count: 2, workflow_runs: [f.run, next] };
  const latest = await f.show();
  expect(latest).toContain(checkStatus.pending);
  expect(latest).not.toContain("Step passed");
  expect(f.paths).not.toContain(f.jobs);
  const g = await fixture();
  const changed = await evidence(g.snap, g.pr.number, expires(), async (url, init) => {
    if (url.endsWith(g.runs) && g.paths.includes(g.runs))
      Object.assign(g.run, { run_attempt: 2, run_started_at: "2026-12-30T01:00:00Z" });
    return g.read(url, init);
  });
  expect(changed).toContain("attempt changed");
  expect(changed).not.toContain("Step passed");
});
test("reject mismatched identities, unsafe IDs and incomplete lists", async () => {
  for (const bad of [
    { id: -4 },
    { id: "1/other" },
    { id: Number.MAX_SAFE_INTEGER + 1 },
    { event: "push" },
    { repository: { full_name: "wrong/repo" } },
    { head_sha: board[1]!.head },
    { pull_requests: [{ number: 12 }] },
  ]) {
    const f = await fixture();
    Object.assign(f.run, bad);
    expect(await f.show()).toContain("Unverified");
    expect(f.paths).toEqual([f.runs]);
  }
  for (const bad of [
    { id: 0 },
    { run_id: 1 },
    { run_attempt: 2 },
    { head_sha: board[1]!.head },
    {
      steps: [
        {
          number: 0,
          name: "test",
          status: checkStatus.completed,
          conclusion: checkConclusion.success,
        },
      ],
    },
  ]) {
    const f = await fixture();
    Object.assign(f.job, bad);
    expect(await f.show()).not.toContain("Step passed");
  }
  const g = await fixture();
  g.data[g.jobs] = { total_count: 110, jobs: [g.job] };
  expect(await g.show()).not.toContain("Step passed");
});
test("scope checks, installation revocation, expiry and rate limits stop evidence reads", async () => {
  const f = await fixture();
  await evidence(f.snap, 999, expires(), f.read);
  await expect(evidence(f.snap, f.pr.number, Date.now() - 1, f.read)).rejects.toThrow();
  expect(f.paths).toEqual([]);
  let checks = 0;
  await expect(
    evidence(f.snap, f.pr.number, expires(), f.read, {
      check: async () => {
        checks++;
        return true;
      },
      active: () => checks < 2,
    }),
  ).rejects.toThrow();
  expect(checks).toBe(2);
  expect(f.paths).toEqual([f.runs]);
  const result = await evidence(f.snap, f.pr.number, expires(), async (url, init) => {
    const response = await f.read(url, init);
    response.headers.set("x-ratelimit-remaining", "0");
    return response;
  });
  expect(result).toContain("rate limit");
  expect(f.paths).toEqual([f.runs, f.runs]);
});
test("empty PR metadata and untrusted labels never establish Chromium or checkout coverage", async () => {
  const f = await fixture(board[0], "0xroylee/gettomo");
  f.run.pull_requests = [];
  f.job.name = "verify \n`<!here> @channel https://example.org";
  f.job.steps = Array.from({ length: 60 }, (_, i) => ({
    ...f.step,
    number: i + 1,
    name: "Run actions/checkout",
  }));
  f.job.steps.push(
    { ...f.step, number: 61, name: "Test packaged CLI and SDK with e2e.com" },
    { ...f.step, number: 62, name: "Check the standalone Slack pilot with simulated delivery" },
  );
  const result = await f.show();
  expect(result).toContain("PR association unverified");
  expect(result).toContain("Chromium replay unverified");
  expect(result).toContain("Test packaged CLI");
  expect(result).toContain("simulated delivery");
  expect(result).toContain("More steps omitted");
  expect(result.length).toBeLessThan(1650);
  expect(result).not.toMatch(/Already covered|@channel|<!here>|https:\/\/example/);
});
test("a partial jobs page retains a linked failure without presenting other steps as passes", async () => {
  const f = await fixture();
  f.job.steps.push({
    ...f.step,
    number: 7,
    name: "Failed setup",
    conclusion: checkConclusion.failure,
  });
  const result = await evidence(f.snap, f.pr.number, expires(), async (url, init) => {
    const res = await f.read(url, init);
    if (url.endsWith(f.jobs)) res.headers.set("link", '<https://example.org/>; rel="next"');
    return res;
  });
  expect(result).toContain("Step failed");
  expect(result).toContain("incomplete");
  expect(result).not.toContain("Step passed");
  expect(result).toContain("/actions/runs/" + f.run.id + "/attempts/1");
  expect(f.paths).toHaveLength(6);
});
test("the latest attempt start wins over a newer run's original creation time", async () => {
  const f = await fixture();
  const rerun = {
    ...f.run,
    id: f.run.id - 1,
    run_attempt: 2,
    created_at: "2026-12-26T01:00:00Z",
    run_started_at: "2026-12-30T01:00:00Z",
    conclusion: checkConclusion.failure,
  };
  const jobs = "actions/runs/" + rerun.id + "/attempts/2/jobs?per_page=100";
  f.data[f.runs] = { total_count: 2, workflow_runs: [rerun, f.run] };
  f.data[jobs] = {
    total_count: 1,
    jobs: [
      {
        ...f.job,
        run_id: rerun.id,
        run_attempt: 2,
        conclusion: checkConclusion.failure,
        steps: [{ ...f.step, conclusion: checkConclusion.failure }],
      },
    ],
  };
  const text = await f.show();
  expect(text).toContain("Step failed");
  expect(text).not.toContain("Step passed");
  expect(f.paths).toContain(jobs);
  expect(f.paths).not.toContain(f.jobs);
  for (const start of [null, "invalid", f.run.created_at]) {
    Object.assign(rerun, { run_started_at: start });
    expect(await f.show()).toContain("Unverified");
  }
});
test("a shared head does not let a different PR or empty association hide linked evidence", async () => {
  const f = await fixture();
  const other = {
    ...f.run,
    id: f.run.id + 1,
    created_at: "2026-12-30T01:00:00Z",
    pull_requests: [{ ...f.pr, number: 42 }],
  };
  const unknown = { ...other, id: other.id + 1, pull_requests: [] };
  for (const run of [other, unknown]) {
    f.data[f.runs] = { total_count: 2, workflow_runs: [run, f.run] };
    const text = await f.show();
    expect(text).toContain("Step passed");
    expect(text).not.toContain("association unverified");
  }
  const conflict = { ...other, pull_requests: [{ ...f.pr, base: { ...f.pr.base, ref: "other" } }] };
  f.data[f.runs] = { total_count: 2, workflow_runs: [conflict, f.run] };
  expect(await f.show()).toContain("Unverified");
});
test("unrecognized GitHub status and conclusion values cannot report a passing step", async () => {
  for (const bad of [
    { status: "future_status" },
    { conclusion: "future_result" },
    { conclusion: [checkConclusion.success] },
  ]) {
    const f = await fixture();
    Object.assign(f.step, bad);
    const text = await f.show();
    expect(text).toContain("Step unknown");
    expect(text).not.toContain("Step passed");
  }
});
