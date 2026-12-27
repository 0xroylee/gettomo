import { afterEach, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import GetTomo, { runStatus, status } from "../../packages/sdk/src/index.ts";
import { assignmentPlan, bin, buildCli, sandbox } from "./cli-sandbox.ts";

const model = "codex/gpt-6.2-sol";
const provider = {
  id: "codex",
  enabled: true,
  status: "ready",
  label: "Codex",
  models: [{ id: "gpt-6.2-sol", label: "Sol", isDefault: true, aliases: [] }],
};
const team = {
  name: "engineering",
  lead: "alex",
  agents: {
    alex: "Coordinate the review.",
    max: "Review APIs.",
    luna: "Find missing tests.",
  },
};
const goal = "Review this repository before release.";
const scenario = {
  providers: [provider],
  replies: [
    { match: "## Final report", text: "Ship after fixing the API tests." },
    {
      match: goal,
      text: assignmentPlan([
        { member: "max", instructions: "Inspect API routes" },
        { member: "luna", instructions: "Check test coverage" },
      ]),
    },
    { match: "Inspect API routes", text: "Route needs validation." },
    { match: "Check test coverage", text: "Test the error case." },
  ],
};
beforeAll(buildCli);
const dirs: string[] = [];
function fixture(data: Record<string, unknown> = scenario) {
  const sb = sandbox(data);
  dirs.push(sb.dir);
  const local = join(sb.dir, "node_modules", ".bin");
  mkdirSync(local, { recursive: true });
  symlinkSync(bin, join(local, "gettomo"));
  const options = { cwd: sb.dir, env: sb.env({}) };
  return { sb, options, tomo: new GetTomo(options) };
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("discovers the local CLI and lists only ready models", async () => {
  const { tomo } = fixture({
    providers: [provider, { ...provider, id: "disabled", enabled: false }],
  });
  expect(await tomo.models.list()).toMatchObject([{ id: model, isDefault: true }]);
});

test("a team defined in code delivers one synthesized answer and persists in the CLI", async () => {
  const { tomo, sb } = fixture();
  const engineering = await tomo.teams.create(team);
  const run = await engineering.run(goal);
  expect(run.status).toBe(status.completed);
  expect(run.result).toBe("Ship after fixing the API tests.");
  expect(run.tasks.map((t) => t.agent).toSorted()).toEqual(["alex", "alex", "luna", "max"]);
  const { messages } = sb.state();
  expect(messages).toHaveLength(4);
  expect(messages[0]?.prompt).toContain(team.agents.luna);
  expect(messages[3]?.prompt).toContain("Route needs validation.");
  expect(messages[3]?.prompt).toContain("Test the error case.");
  expect(sb.run(["group", "show", team.name]).stdout).toContain("luna");
  expect((await tomo.runs.retrieve(run.id)).result).toBe(run.result);
});

test("an ambiguous or missing default needs a model, an existing agent keeps its choice", async () => {
  const { sb, tomo, options } = fixture({});
  const definition = { name: "max", role: team.agents.max };
  await expect(tomo.agents.create(definition)).rejects.toThrow("model");
  sb.setScenario({ providers: [] });
  await expect(tomo.agents.create(definition)).rejects.toThrow("model");
  sb.setScenario({});
  const max = await new GetTomo({ ...options, model }).agents.create(definition);
  expect(max.model).toBe(model);
  expect((await tomo.agents.create(definition)).model).toBe(model);
  const reply = await max.ask("Hello");
  expect(reply.result).toBe("Done: Hello");
  expect((await tomo.agents.retrieve("max")).name).toBe("max");
});

test("provisioning preflights all agents, supports concurrent retries and refuses conflicts", async () => {
  const { sb, tomo } = fixture();
  const invalid = {
    ...team,
    agents: { ...team.agents, luna: { role: "QA", model: "bad/unknown" } },
  };
  await expect(tomo.teams.create(invalid)).rejects.toMatchObject({ code: "invalid" });
  expect(await tomo.agents.list()).toHaveLength(0);
  await Promise.all([tomo.teams.create(team), tomo.teams.create(team)]);
  expect((await tomo.teams.list()).map((t) => t.name)).toEqual([team.name]);
  expect((await tomo.teams.retrieve(team.name)).lead).toBe(team.lead);
  expect(sb.run(["remember", "max", "Do not overwrite"]).status).toBe(0);
  expect(sb.run(["set", "max", "avatar", ":rocket:"]).status).toBe(0);
  await tomo.teams.create(team);
  for (const changed of [
    { ...team, lead: "luna" },
    { ...team, agents: { ...team.agents, max: "Changed" } },
    { ...team, agents: { ...team.agents, bob: "Review UI." } },
  ]) {
    await expect(tomo.teams.create(changed)).rejects.toMatchObject({ code: "conflict" });
  }
  expect(await tomo.agents.list()).toHaveLength(3);
  expect(sb.run(["memory", "max"]).stdout).toContain("Do not overwrite");
  expect((await tomo.agents.retrieve("max")).avatar).toBe(":rocket:");
});

test("reconnect, lookup and replay a paused final report without resending tasks", async () => {
  const { sb, tomo, options } = fixture({ ...scenario, faults: { awaitSynthesis: "permission" } });
  const engineering = await tomo.teams.create(team);
  const key = "pr42";
  const paused = await engineering.run(goal, { idempotencyKey: key });
  expect(paused).toMatchObject({ status: status.needsAttention, result: null });
  expect((await tomo.runs.retrieve(paused.id)).status).toBe(status.needsAttention);
  const other = join(sb.dir, "other");
  mkdirSync(other);
  const away = new GetTomo({ ...options, cwd: other });
  for (const call of [away.runs.retrieve, away.runs.resume, away.runs.cancel])
    await expect(call(paused.id)).rejects.toMatchObject({ code: "conflict" });
  sb.setScenario({ ...scenario, host: "another" });
  await expect(new GetTomo(options).runs.resume(paused.id)).rejects.toMatchObject({
    code: "conflict",
  });
  sb.setScenario(scenario);
  const finished = await new GetTomo(options).runs.resume(paused.id);
  expect(finished).toMatchObject({
    id: paused.id,
    status: status.completed,
    result: "Ship after fixing the API tests.",
  });
  expect((await engineering.run(goal, { idempotencyKey: key })).id).toBe(finished.id);
  await expect(engineering.run("Other goal", { idempotencyKey: key })).rejects.toMatchObject({
    code: "conflict",
  });
  expect(sb.state().messages).toHaveLength(4);
});

test("a CLI team can answer directly or start in the background and cancel before delegation", async () => {
  const { sb, tomo } = fixture({});
  sb.setup();
  const saved = await tomo.teams.retrieve(team.name);
  expect(await saved.run("Hello")).toMatchObject({
    status: status.completed,
    result: "Done: Hello",
  });
  sb.setScenario(scenario);
  const active = await saved.run(goal, { wait: false });
  expect(active).toMatchObject({ status: status.running, result: null });
  const stopped = await active.cancel();
  expect(stopped).toMatchObject({ status: runStatus.cancelled, result: null });
  expect((await stopped.resume()).status).toBe(runStatus.cancelled);
  expect(sb.state().messages).toHaveLength(2);
});

test("a pending leader returns a resumable run at the deadline", async () => {
  const { sb, tomo } = fixture({ ...scenario, faults: { await: "timeout" } });
  const saved = await tomo.teams.create(team);
  const pending = await saved.run(goal, { timeoutMs: 200 });
  expect(pending).toMatchObject({ status: status.running, result: null });
  sb.setScenario(scenario);
  expect((await pending.resume()).status).toBe(status.completed);
  expect(sb.state().messages).toHaveLength(4);
});

test("a failed prerequisite prevents dependent work and synthesis", async () => {
  const { sb, tomo } = fixture({
    ...scenario,
    rejectWorkers: ["max"],
    replies: [
      {
        match: goal,
        text: assignmentPlan([
          { member: "max", instructions: "Inspect routes" },
          { member: "luna", instructions: "Check findings", dependsOn: ["max"] },
        ]),
      },
    ],
  });
  const run = await (await tomo.teams.create(team)).run(goal);
  expect(run.status).toBe(runStatus.blocked);
  expect(run.result).toBeNull();
  expect(run.error).toContain("run show");
  expect(sb.state().messages).toHaveLength(1);
});

test("a lost start acknowledgement is reconciled without a second send", async () => {
  const { tomo, sb } = fixture({
    ...scenario,
    faults: { start: "uncertain-after", inspect: "unavailable" },
  });
  const saved = await tomo.teams.create(team);
  const pending = await saved.run(goal);
  expect(pending.status).toBe(status.uncertain);
  sb.setScenario({ ...scenario, awaitDelayMs: 700 });
  expect((await pending.resume({ wait: false, timeoutMs: 3000 })).status).toBe(status.running);
  expect(sb.state().messages).toHaveLength(1);
  sb.setScenario(scenario);
  expect((await pending.resume()).status).toBe(status.completed);
  expect(sb.state().messages).toHaveLength(4);
});

test("a partially provisioned team can resume and respects individual models", async () => {
  const { tomo, options, sb } = fixture({});
  const other = "claude/claude-opus-5-5";
  const client = new GetTomo({ ...options, model });
  await client.agents.create({ name: "alex", role: team.agents.alex });
  await client.teams.create({
    ...team,
    agents: {
      ...team.agents,
      max: { role: team.agents.max, model: other, description: "API specialist" },
    },
  });
  expect((await tomo.agents.retrieve("max")).model).toBe(other);
  expect((await tomo.agents.retrieve("luna")).model).toBe(model);
  const saved = await tomo.teams.retrieve(team.name);
  await saved.run("Reply directly");
  expect(sb.state().messages[0]?.prompt).toContain("API specialist");
});

const check = (
  program: string,
  args: string[],
  cwd: string,
  env: Record<string, string | undefined>,
) => {
  const result = spawnSync(program, args, { cwd, env, encoding: "utf8", timeout: 20000 });
  if (result.status !== 0)
    throw new Error(`${program} ${args.join(" ")}: ${result.error ?? result.stderr}`);
  return result.stdout.trim();
};

test("the installed README example runs unchanged in Node and Bun", () => {
  const root = join(import.meta.dir, "../..");
  const version = (pkg: string) =>
    (JSON.parse(readFileSync(join(root, pkg, "package.json"), "utf8")) as { version: string })
      .version;
  const archive = (name: string) => join(root, "dist/release", name + ".tgz");
  for (const target of ["package:cli", "package:sdk"])
    check("bun", ["run", target], root, process.env);
  for (const program of ["node", "bun"]) {
    const reviewScenario = {
      ...scenario,
      replies: [
        { match: "## Final report", text: "Ship after fixing the API tests." },
        {
          match: "## Group @engineering",
          text: assignmentPlan([{ member: "max", instructions: "Inspect API routes" }]),
        },
        {
          match: goal,
          text: assignmentPlan([
            { member: "api", instructions: "Inspect API routes" },
            { member: "qa", instructions: "Check test coverage" },
          ]),
        },
      ],
    };
    const sb = sandbox(reviewScenario);
    dirs.push(sb.dir);
    const run = (cmd: string, ...args: string[]) => check(cmd, args, sb.dir, sb.env({}));
    writeFileSync(join(sb.dir, "package.json"), JSON.stringify({ private: true, type: "module" }));
    run(
      "npm",
      "install",
      "--offline",
      "--no-audit",
      "--no-fund",
      "--ignore-scripts",
      archive("gettomo-" + version("apps/cli")),
      archive("gettomo-sdk-" + version("packages/sdk")),
    );
    const readme = join(sb.dir, "node_modules/@gettomo/sdk/README.md");
    const runExample = (path: string) => {
      const text = readFileSync(path, "utf8");
      const source = text.split("```ts\n")[1]?.split("```")[0]?.trim();
      if (!source) throw new Error(`Missing SDK quickstart in ${path}`);
      if (path === readme) expect(source.split("\n").length).toBeLessThanOrEqual(15);
      writeFileSync(join(sb.dir, "review.mjs"), source);
      return run(program, "review.mjs");
    };
    expect(runExample(readme)).toBe("Ship after fixing the API tests.");
    expect(sb.state().messages).toHaveLength(4);

    // A permission pause must identify the run to resume, even when it carries an error.
    sb.setScenario({});
    sb.setup();
    const faults = { awaitSynthesis: "permission" } as const;
    sb.setScenario({ ...reviewScenario, faults });
    const guides = [
      readme,
      join(root, "docs/sdk.md"),
      join(root, "README.md"),
      join(root, "README.zh-CN.md"),
    ];
    for (const [index, guide] of guides.entries()) {
      const output = runExample(guide);
      expect(output).toContain(`Run #${index + 2} (${runStatus.needsAttention})`);
      expect(output).toContain("Review pending permissions");
    }
  }
}, 60000);

test("concurrent retries share one run, even at the key length boundary", async () => {
  const { tomo, sb } = fixture();
  const saved = await tomo.teams.create(team);
  const idempotencyKey = "x".repeat(117);
  await expect(saved.run(goal, { idempotencyKey: idempotencyKey + "x" })).rejects.toThrow("117");
  const [a, b] = await Promise.all([
    saved.run(goal, { idempotencyKey }),
    saved.run(goal, { idempotencyKey }),
  ]);
  expect(a.id).toBe(b.id);
  expect(a.result).toBe("Ship after fixing the API tests.");
  expect(b.result).toBe(a.result);
  expect(sb.state().messages).toHaveLength(4);
});
test("failed synthesis has no final answer", async () => {
  const { tomo, sb } = fixture({ ...scenario, faults: { awaitSynthesis: "error" } });
  const saved = await tomo.teams.create(team);
  const run = await saved.run(goal);
  expect(run).toMatchObject({ status: status.failed, result: null });
  expect(sb.state().messages).toHaveLength(4);
});

test("corrupt profiles remain byte-identical and block provisioning", async () => {
  const { sb, tomo } = fixture();
  await tomo.agents.create({ name: "luna", role: team.agents.luna });
  const path = join(sb.home, "friends", "luna", "friend.yaml");
  const corrupted = "name: luna\nname: different\n";
  writeFileSync(path, corrupted);
  await expect(tomo.teams.create(team)).rejects.toMatchObject({ code: "blocked" });
  expect(readFileSync(path, "utf8")).toBe(corrupted);
  expect(await tomo.teams.list()).toHaveLength(0);
  expect(await tomo.agents.list()).toHaveLength(1);
});

test("cancelling a team with one busy slot preserves its dispatched task", async () => {
  const { tomo, sb } = fixture();
  const saved = await tomo.teams.create(team);
  const started = await saved.run(goal, { wait: false, limit: 1 });
  sb.setScenario({ ...scenario, faults: { awaitWorker: "permission" } });
  const active = await started.resume();
  expect(active.tasks.map((t) => t.agent)).toEqual(["alex", "max"]);
  expect(active.status).toBe(status.needsAttention);
  const cancelled = await active.cancel();
  expect(cancelled.status).toBe(runStatus.cancelled);
  expect(cancelled.tasks.map((t) => t.agent)).toEqual(["alex", "max"]);
  expect(sb.state().messages).toHaveLength(2);
});
