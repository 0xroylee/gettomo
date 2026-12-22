import { beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Live smoke against a real Paseo daemon. Skipped unless GETTOMO_LIVE_PASEO_URL is set, so CI
 * never needs a daemon or credentials. It runs from a fresh temporary working directory and data
 * directory, starts only new sessions and sends short prompts that ask for no tools or file access.
 *
 *   GETTOMO_LIVE_PASEO_URL=ws://127.0.0.1:6767/ws bun run test:live
 */
const url = process.env["GETTOMO_LIVE_PASEO_URL"];
const lead = process.env["GETTOMO_LIVE_LEAD_MODEL"] ?? "claude/claude-opus-5-5";
const worker = process.env["GETTOMO_LIVE_WORKER_MODEL"] ?? "codex/gpt-6.2-sol";
const repo = join(import.meta.dir, "..", "..");
const bin = join(repo, "apps", "cli", "dist", "gettomo.js");
const NO_TOOLS = "Do not use any tools, commands or files.";

const dir = mkdtempSync(join(tmpdir(), "friends-live-"));
const friends = (args: ReadonlyArray<string>) => {
  const result = spawnSync(bin, [...args, "--json"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 900_000,
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: dir,
      GETTOMO_HOME: join(dir, "home"),
      GETTOMO_PASEO_URL: url ?? "",
    },
  });
  if (result.error) throw result.error;
  const parsed = result.stdout ? JSON.parse(result.stdout) : null;
  return { status: result.status, json: parsed, stderr: result.stderr };
};
const ok = (args: ReadonlyArray<string>) => {
  const result = friends(args);
  if (result.status !== 0) {
    throw new Error(`gettomo ${args.join(" ")} exited ${result.status}: ${result.stderr}`);
  }
  return result.json;
};

describe.skipIf(url === undefined)("gettomo against a live Paseo daemon", () => {
  beforeAll(() => {
    const build = spawnSync("bun", ["run", "build"], {
      cwd: join(repo, "apps", "cli"),
      encoding: "utf8",
    });
    if (build.status !== 0) throw new Error(build.stderr);
  });

  test("two friends with different models, delegation, resume, attach and retries", async () => {
    ok(["init"]);
    const models = ok(["models"]) as Array<{ id: string; models: Array<{ id: string }> }>;
    const refs = models.flatMap((p) => p.models.map((m) => `${p.id}/${m.id}`));
    expect(refs).toContain(lead);
    expect(refs).toContain(worker);
    expect(
      friends(["create", "ghost", "--preset", "engineer", "--model", "claude/no-such-model"])
        .status,
    ).toBe(2);

    ok(["create", "alex", "--preset", "manager", "--model", lead]);
    ok(["create", "max", "--preset", "engineer", "--model", worker]);
    ok(["remember", "alex", "Private manager note: TANGERINE-42"]);
    ok(["group", "create", "engineering", "--lead", "alex", "--members", "alex,max"]);

    const group = ok([
      "ask",
      "@engineering",
      `${NO_TOOLS} Delegate exactly one task to max: reply with the single word PONG. Use synthesize true. After receiving the result include PONG in your final answer.`,
      "--timeout",
      "600",
    ]);
    expect(group.task).toMatchObject({ id: 1, kind: "group", status: "completed" });
    const assigned = group.assignments.filter((a: { outcome: string }) => a.outcome === "assigned");
    expect(assigned).toHaveLength(1);
    expect(assigned[0].child.task).toMatchObject({ friend: "max", status: "completed" });
    expect(assigned[0].child.task.result).toContain("PONG");
    expect(group.synthesis.task).toMatchObject({
      kind: "synthesis",
      status: "completed",
      agentId: group.task.agentId,
    });
    expect(group.synthesis.task.result).toContain("PONG");

    const sessions = ok(["sessions"]) as Array<{
      friend: string;
      model: string;
      agentId: string;
      host: string;
    }>;
    expect(sessions.map((s) => [s.friend, s.model])).toEqual([
      ["alex", lead],
      ["max", worker],
    ]);
    expect(new Set(sessions.map((s) => s.host)).size).toBe(1);

    // Discovery reads the same directory. A preview does not open a third agent.
    const visible = ok(["sessions", "--live"]) as Array<{ agentId: string }>;
    expect(visible.map((row) => row.agentId).toSorted()).toEqual(
      sessions.map((row) => row.agentId).toSorted(),
    );
    const preview = ok(["route", "@engineering", "PONG"]);
    expect(preview.decision).toBe("reuse");
    expect(preview.match.agentId).toBe(sessions[1]?.agentId);
    expect(ok(["tasks"])).toHaveLength(3);

    // A later process resumes the same task without dispatching again.
    const resumed = ok(["resume", "1"]);
    expect(resumed.delivery).toBe("already-sent");
    expect(resumed.synthesis.task.id).toBe(group.synthesis.task.id);
    expect(ok(["tasks"])).toHaveLength(3);

    const followUp = ok([
      "resume",
      "2",
      `${NO_TOOLS} Reply with the single word PING.`,
      "--timeout",
      "600",
    ]);
    expect(followUp.task).toMatchObject({
      kind: "followup",
      agentId: sessions[1]?.agentId,
      status: "completed",
    });
    expect(followUp.task.result).toContain("PING");

    // Concurrent retries with one request ID start one session.
    const retry = [
      "ask",
      "max",
      `${NO_TOOLS} Reply with the single word READY.`,
      "--request-id",
      "live-retry-1",
    ];
    const procs = [1, 2, 3].map(() =>
      Bun.spawn([bin, ...retry, "--json"], {
        cwd: dir,
        env: {
          PATH: process.env["PATH"] ?? "",
          HOME: dir,
          GETTOMO_HOME: join(dir, "home"),
          GETTOMO_PASEO_URL: url ?? "",
        },
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const codes = await Promise.all(procs.map((p) => p.exited));
    expect(codes.every((c) => c === 0 || c === 5)).toBe(true);
    const afterRetry = ok(["sessions"]) as Array<{ agentId: string }>;
    expect(afterRetry).toHaveLength(3);

    // Track an existing session as a new task without sending, then wait on it.
    const attached = ok(["link", "max", "--agent", sessions[1]?.agentId ?? ""]);
    expect(attached.task.kind).toBe("attached");
    const waited = ok(["resume", String(attached.task.id), "--timeout", "600"]);
    expect(waited.task.status).toBe("completed");
    expect(ok(["sessions"])).toHaveLength(3);

    // Reuse only the direct ask. A delegated worker belongs to the group.
    const reused = ok(["ask", "max", NO_TOOLS + " Reply with the single word READY.", "--reuse"]);
    expect(reused.task.kind).toBe("followup");
    expect(reused.task.result).toContain("READY");
    expect(ok(["sessions"])).toHaveLength(3);

    // A second independent CLI home advances the same session before this
    // one's no-wait response can be collected. Neither relies on test hooks.
    const earlier = ok([
      "resume",
      String(reused.task.id),
      NO_TOOLS + " Reply with the single word EARLIER.",
      "--no-wait",
    ]);
    const otherHome = join(dir, "other-home");
    const other = (args: string[]) => ok([...args, "--home", otherHome]);
    other(["init"]);
    other(["create", "max", "--preset", "engineer", "--model", worker]);
    const reference = other(["link", "max", "--agent", earlier.task.agentId]);
    const firstReply = other(["resume", String(reference.task.id)]);
    expect(firstReply.task.result).toContain("EARLIER");
    const later = other([
      "resume",
      String(reference.task.id),
      NO_TOOLS + " Reply with the single word LATER.",
    ]);
    expect(later.task.result).toContain("LATER");
    const collected = friends(["resume", String(earlier.task.id)]);
    expect(collected.status).toBe(5);
    expect(ok(["task", String(earlier.task.id)]).task.result).toBeNull();

    for (const name of ["luna", "qa"])
      ok(["create", name, "--preset", "engineer", "--model", worker]);
    ok(["group", "create", "pipeline", "--lead", "alex", "--members", "alex,max,luna,qa"]);
    const pipeline = ok([
      "ask",
      "@pipeline",
      NO_TOOLS +
        ' Delegate exactly three tasks. Max and Luna are independent. Ask Max to reply only RED, Luna only BLUE. Ask qa to repeat both words from its prerequisite reports, with dependsOn ["max","luna"]. Use synthesize true and include both words in the final answer. All members must avoid tools and file access.',
    ]);
    expect(pipeline.assignments).toHaveLength(3);
    const qa = pipeline.assignments.find((a: { member: string }) => a.member === "qa");
    expect(qa.dependsOn.toSorted()).toEqual(["luna", "max"]);
    for (const word of ["RED", "BLUE"]) {
      expect(qa.child.task.result).toContain(word);
      expect(pipeline.synthesis.task.result).toContain(word);
    }
    expect(pipeline.synthesis.task.agentId).toBe(pipeline.task.agentId);
    expect(ok(["resume", String(pipeline.task.id)]).synthesis.task.id).toBe(
      pipeline.synthesis.task.id,
    );
    // The manager's memory reached only the manager.
    expect(ok(["memory", "max"]).entries).toEqual([]);
  }, 1_800_000);
});
