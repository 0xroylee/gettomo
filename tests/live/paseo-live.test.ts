import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  liveCoverageTracker,
  parseLiveTier,
  scenarios,
} from "../../packages/runtimes/test/paseo-live-plan.ts";
import {
  cleanupLiveRun,
  connectPaseoCleanupClient,
  LiveTimingRecorder,
  liveRunPrefix,
  removeLiveRunDirectory,
  resolveLiveModels,
  validatePaseoUrl,
} from "../../packages/runtimes/test/paseo-live-support.ts";

const url = process.env["GETTOMO_LIVE_PASEO_URL"];
const repo = join(import.meta.dir, "..", "..");
const bin = join(repo, "apps", "cli", "dist", "gettomo.js");
const NO_TOOLS = "Do not use any tools, commands or files.";
const runId = crypto.randomUUID();
const tracker = liveCoverageTracker();
let build: Promise<number> | undefined;
const tier = parseLiveTier(process.env["GETTOMO_LIVE_TIER"]);

function liveRun(scenario: keyof typeof scenarios, endpoint: string, timeout: number) {
  const tmpRoot = realpathSync(tmpdir());
  const dir = mkdtempSync(join(tmpRoot, liveRunPrefix(runId, scenarios[scenario].id)));
  const timing = new LiveTimingRecorder([endpoint, dir, repo]);
  // Reserve time for closing the cleanup client and removing the local directory.
  const signal = AbortSignal.timeout(timeout - 75_000);
  const env = {
    PATH: process.env["PATH"] ?? "",
    HOME: dir,
    GETTOMO_HOME: join(dir, "home"),
    GETTOMO_PASEO_URL: endpoint,
  };

  const friends = (args: readonly string[], readJson = true) => {
    const argv = [...args, "--json"];
    return timing
      .time(args[0] ?? "unknown", argv, async () => {
        const child = Bun.spawn([bin, ...argv], {
          cwd: dir,
          env,
          signal,
          stdout: readJson ? "pipe" : "ignore",
          stderr: "ignore",
        });
        const [status, stdout] = await Promise.all([child.exited, child.stdout?.text()]);
        return { status, stdout };
      })
      .then(({ status, stdout }) => ({ status, json: stdout ? JSON.parse(stdout) : null }));
  };
  const ok = async (args: readonly string[]) => {
    const result = await friends(args);
    if (result.status !== 0) {
      throw new Error("gettomo " + args[0] + " exited " + result.status);
    }
    return result.json;
  };

  async function cleanup() {
    if (process.env["GETTOMO_LIVE_KEEP"] === "1") return;
    try {
      const client = await connectPaseoCleanupClient(endpoint);
      const timer = setTimeout(() => void client.close().catch(() => undefined), 30_000);
      try {
        const result = await cleanupLiveRun(client, { dir, tmpRoot });
        for (const warning of result.warnings) console.warn(warning);
      } finally {
        clearTimeout(timer);
        await client.close();
      }
    } catch {
      console.warn("Paseo live cleanup did not finish.");
    } finally {
      removeLiveRunDirectory(dir, tmpRoot);
    }
  }

  return { dir, timing, friends, ok, cleanup };
}

type Context = ReturnType<typeof liveRun> &
  ReturnType<typeof resolveLiveModels> & {
    models: Parameters<typeof resolveLiveModels>[0];
    create: (name: string, preset: string, model: string) => Promise<void>;
    checked: (entry: string, code?: number) => void;
  };

function register(
  run: typeof test,
  scenario: keyof typeof scenarios,
  timeout: number,
  work: (context: Context) => Promise<void>,
) {
  const { id, title } = scenarios[scenario];
  tracker.register(id);
  run(
    title,
    async () => {
      tracker.executed(id);
      const endpoint = validatePaseoUrl(url ?? "");
      build ??= Bun.spawn(["bun", "run", "build"], {
        cwd: join(repo, "apps", "cli"),
        stdout: "ignore",
        stderr: "ignore",
        signal: AbortSignal.timeout(30_000),
      }).exited;
      if ((await build) !== 0) throw new Error("Could not build the gettomo CLI for live testing.");
      const live = liveRun(scenario, endpoint, timeout);
      try {
        await live.ok(["init"]);
        const models = await live.ok(["models"]);
        const chosen = resolveLiveModels(models, process.env);
        await work({
          ...live,
          ...chosen,
          models,
          async create(name, preset, model) {
            await live.ok(["create", name, "--preset", preset, "--model", model]);
          },
          checked: (entry, code) => tracker.checked(id, entry, code),
        });
        expect(tracker.scenarioProblems(id)).toEqual([]);
      } catch (error) {
        const message =
          error instanceof Error ? live.timing.sanitize(error.message) : "Live scenario failed.";
        // oxlint-disable-next-line eslint/preserve-caught-error -- The original error can contain secrets.
        throw new Error(message + "\n" + live.timing.formatFailureTrace());
      } finally {
        await live.cleanup();
      }
    },
    timeout,
  );
}

afterAll(() => {
  expect(tracker.problems(tier, url !== undefined)).toEqual([]);
});

register(
  test.skipIf(url === undefined),
  "smoke",
  600_000,
  async ({ ok, friends, create, lead, worker, models, checked }) => {
    const refs = models.flatMap((p) => p.models.map((m) => `${p.id}/${m.id}`));
    expect(refs).toContain(lead);
    expect(refs).toContain(worker);
    checked("models");
    const invalid = await friends([
      "create",
      "ghost",
      "--preset",
      "engineer",
      "--model",
      "claude/no-such-model",
    ]);
    expect(invalid.status).toBe(2);
    checked("invalid model", invalid.status);

    await create("alex", "manager", lead);
    await create("max", "engineer", worker);
    await ok(["remember", "alex", "Private manager note: TANGERINE-42"]);
    await ok(["group", "create", "engineering", "--lead", "alex", "--members", "alex,max"]);

    const group = await ok([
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

    checked("delegation and synthesis");

    const sessions = (await ok(["sessions"])) as Array<{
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
    const visible = (await ok(["sessions", "--live"])) as Array<{ agentId: string }>;
    expect(visible.map((row) => row.agentId).toSorted()).toEqual(
      sessions.map((row) => row.agentId).toSorted(),
    );
    const preview = await ok(["route", "@engineering", "PONG"]);
    expect(preview.decision).toBe("reuse");
    expect(preview.match.agentId).toBe(sessions[1]?.agentId);
    expect(await ok(["tasks"])).toHaveLength(3);

    checked("discovery and route preview");

    // A later process resumes the same task without dispatching again.
    const resumed = await ok(["resume", "1"]);
    expect(resumed.delivery).toBe("already-sent");
    expect(resumed.synthesis.task.id).toBe(group.synthesis.task.id);
    expect(await ok(["tasks"])).toHaveLength(3);

    const followUp = await ok([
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

    checked("resume");
  },
);

describe.skipIf(url === undefined)("gettomo against a live Paseo daemon", () => {
  register(test, "retries", 600_000, async ({ ok, friends, create, lead, worker, checked }) => {
    await create("alex", "manager", lead);
    await create("max", "engineer", worker);
    await ok(["remember", "alex", "Private manager note: TANGERINE-42"]);
    await ok(["group", "create", "engineering", "--lead", "alex", "--members", "alex,max"]);

    await ok([
      "ask",
      "@engineering",
      NO_TOOLS +
        " Delegate exactly one task to max: reply with the single word PONG. Use synthesize true.",
    ]);
    const sessions = (await ok(["sessions"])) as Array<{ friend: string; agentId: string }>;
    const delegated = sessions.find((session) => session.friend === "max");
    expect(sessions).toHaveLength(2);
    expect(delegated).toBeDefined();

    // Concurrent retries with one request ID start one session.
    const retry = [
      "ask",
      "max",
      `${NO_TOOLS} Reply with the single word READY.`,
      "--request-id",
      "live-retry-1",
    ];
    const attempts = await Promise.allSettled([1, 2, 3].map(() => friends(retry, false)));
    const codes = attempts.map((attempt) => {
      if (attempt.status === "rejected") throw attempt.reason;
      return attempt.value.status;
    });
    expect(codes.every((c) => c === 0 || c === 5)).toBe(true);
    const afterRetry = (await ok(["sessions"])) as Array<{ agentId: string }>;
    expect(afterRetry).toHaveLength(3);

    checked("concurrent retry");

    // Track an existing session as a new task without sending, then wait on it.
    const attached = await ok(["link", "max", "--agent", delegated?.agentId ?? ""]);
    expect(attached.task.kind).toBe("attached");
    const waited = await ok(["resume", String(attached.task.id), "--timeout", "600"]);
    expect(waited.task.status).toBe("completed");
    expect(await ok(["sessions"])).toHaveLength(3);

    checked("session linking");

    // Reuse only the direct ask. A delegated worker belongs to the group.
    const reused = await ok([
      "ask",
      "max",
      NO_TOOLS + " Reply with the single word READY.",
      "--reuse",
    ]);
    expect(reused.task.kind).toBe("followup");
    expect(reused.task.result).toContain("READY");
    expect(await ok(["sessions"])).toHaveLength(3);

    checked("direct reuse");
  });

  register(test, "crossHome", 600_000, async ({ dir, ok, friends, create, worker, checked }) => {
    // A second independent CLI home advances the same session before this
    // one's no-wait response can be collected. Neither relies on test hooks.
    await create("max", "engineer", worker);
    const direct = await ok(["ask", "max", NO_TOOLS + " Reply with the single word READY."]);
    const earlier = await ok([
      "resume",
      String(direct.task.id),
      NO_TOOLS + " Reply with the single word EARLIER.",
      "--no-wait",
    ]);
    const otherHome = join(dir, "other-home");
    const other = (args: string[]) => ok([...args, "--home", otherHome]);
    await other(["init"]);
    await other(["create", "max", "--preset", "engineer", "--model", worker]);
    const reference = await other(["link", "max", "--agent", earlier.task.agentId]);
    const firstReply = await other(["resume", String(reference.task.id)]);
    expect(firstReply.task.result).toContain("EARLIER");
    const later = await other([
      "resume",
      String(reference.task.id),
      NO_TOOLS + " Reply with the single word LATER.",
    ]);
    expect(later.task.result).toContain("LATER");
    checked("cross-home advance");
    const collected = await friends(["resume", String(earlier.task.id)]);
    expect(collected.status).toBe(5);
    expect((await ok(["task", String(earlier.task.id)])).task.result).toBeNull();

    checked("unconfirmed collection", collected.status);
  });

  register(test, "pipeline", 900_000, async ({ ok, create, lead, worker, checked }) => {
    await create("alex", "manager", lead);
    await create("max", "engineer", worker);
    await ok(["remember", "alex", "Private manager note: TANGERINE-42"]);
    for (const name of ["luna", "qa"])
      await ok(["create", name, "--preset", "engineer", "--model", worker]);
    await ok(["group", "create", "pipeline", "--lead", "alex", "--members", "alex,max,luna,qa"]);
    const pipeline = await ok([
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
    expect((await ok(["resume", String(pipeline.task.id)])).synthesis.task.id).toBe(
      pipeline.synthesis.task.id,
    );
    checked("DAG and synthesis");
    // The manager's memory reached only the manager.
    expect((await ok(["memory", "max"])).entries).toEqual([]);
    checked("memory isolation");
  });
});
