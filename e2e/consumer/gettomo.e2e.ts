import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import GetTomo, {
  preset,
  runStatus,
  status,
  stripAssignmentFences,
  type TomoTurnReport,
  tomoExitCodeFor,
} from "@gettomo/sdk";
import { afterEach, expect, test } from "e2e";
import { scriptedCli } from "../../tests/integration/scripted-cli.ts";
import { goal, model, scenario, team } from "../../tests/integration/team-scenario.ts";

const bin = join(process.cwd(), "consumer/node_modules/.bin/gettomo");
const taskKind = { group: "group" } as const;
const error = { conflict: "conflict" } as const;
const fault = {
  permission: "permission",
  lost: "uncertain-after",
  unavailable: "unavailable",
} as const;
const homes = new Set<string>();

function fixture() {
  const cli = scriptedCli(bin, scenario);
  homes.add(cli.dir);
  const connect = () => new GetTomo({ cwd: cli.dir, env: cli.env({}), command: [bin] });
  const sends = () => {
    const db = new DatabaseSync(cli.scenarioPath + ".state.db", { readOnly: true });
    try {
      return db.prepare("SELECT COUNT(*) AS total FROM messages").get()?.["total"];
    } finally {
      db.close();
    }
  };
  return { cli, connect, sends };
}

afterEach(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
  homes.clear();
});

test("CLI persists one answer across retries and rejects a changed request", async () => {
  const { cli, connect, sends } = fixture();
  cli.json(["init"]);
  cli.json(["create", "max", "--preset", preset.engineer, "--model", model]);
  const requestId = "check";
  const ask = (prompt: string) => ["ask", "max", prompt, "--request-id", requestId];
  const { task } = cli.json<TomoTurnReport>(ask("Inspect API routes"));
  expect(task).toMatchObject({ status: status.completed, result: "Route needs validation." });
  expect(cli.json(ask(task.prompt))).toMatchObject({ task: { id: task.id, result: task.result } });
  expect(cli.json(ask("Changed"), tomoExitCodeFor(error.conflict))).toMatchObject({
    error: { code: error.conflict },
  });
  expect(cli.json(["tasks"])).toHaveLength(1);
  expect((await connect().agents.retrieve("max")).model).toBe(model);
  expect(sends()).toBe(1);
});

test("CLI resumes background work on an SDK team and collects the report once", async () => {
  const { cli, connect, sends } = fixture();
  const saved = await connect().teams.create(team);
  const { task } = cli.json<TomoTurnReport>(["ask", "@" + saved.name, goal, "--no-wait"]);
  expect(task).toMatchObject({ status: status.running, result: null });
  expect(sends()).toBe(1);
  const collect = () => cli.json<TomoTurnReport>(["resume", String(task.id)]);
  const report = collect();
  expect(report.assignments.map((a) => a.member).toSorted()).toEqual(["luna", "max"]);
  expect(report.synthesis?.task).toMatchObject({
    parentId: task.id,
    status: status.completed,
    result: "Ship after fixing the API tests.",
  });
  expect(collect().synthesis?.task.id).toBe(report.synthesis?.task.id);
  expect(sends()).toBe(4);
});

test("SDK delegates to two teammates and the CLI can inspect every task", async () => {
  const { cli, connect, sends } = fixture();
  const saved = await connect().teams.create(team);
  const run = await saved.run(goal);
  expect(run).toMatchObject({
    status: runStatus.completed,
    result: "Ship after fixing the API tests.",
  });
  expect(run.tasks.map((t) => t.agent).toSorted()).toEqual(["alex", "alex", "luna", "max"]);
  for (const { id, agent, kind, result } of run.tasks) {
    const { task } = cli.json<TomoTurnReport>(["task", String(id)]);
    expect(task).toMatchObject({ id, friend: agent, kind, status: status.completed });
    if (kind === taskKind.group) {
      expect(task.result).toContain("friends-assignments");
      expect(result).toBe("Plan");
    }
    if (task.result === null || result === null) throw new Error("Missing result for task #" + id);
    expect(stripAssignmentFences(task.result)).toBe(result);
  }
  expect((await connect().runs.retrieve(run.id)).tasks).toEqual(run.tasks);
  expect(sends()).toBe(4);
});

test("core pauses for permission and resumes the original run without duplicate dispatch", async () => {
  const { cli, connect, sends } = fixture();
  cli.setScenario({ ...scenario, faults: { awaitSynthesis: fault.permission } });
  const key = { idempotencyKey: "release-review" };
  const paused = await (await connect().teams.create(team)).run(goal, key);
  expect(paused).toMatchObject({ status: runStatus.needsAttention, result: null });
  expect(sends()).toBe(4);
  cli.setScenario(scenario);
  const finished = await connect().runs.resume(paused.id);
  expect(finished).toMatchObject({
    id: paused.id,
    status: runStatus.completed,
    result: "Ship after fixing the API tests.",
  });
  expect(finished.tasks.map((t) => t.id)).toEqual(paused.tasks.map((t) => t.id));
  const replay = await (await connect().teams.retrieve(team.name)).run(goal, key);
  expect(replay.id).toBe(paused.id);
  expect(cli.json(["tasks"])).toHaveLength(4);
  expect(sends()).toBe(4);
});

test("a cancelled SDK run stays cancelled after reconnecting", async () => {
  const { connect, sends } = fixture();
  const saved = await connect().teams.create(team);
  const pending = await saved.run(goal, { wait: false });
  expect(pending.status).toBe(runStatus.running);
  await pending.cancel();
  const stopped = await connect().runs.resume(pending.id);
  expect(stopped).toMatchObject({ id: pending.id, status: runStatus.cancelled, result: null });
  expect(sends()).toBe(1);
});

test("core recovers a lost start acknowledgement without sending the goal again", async () => {
  const { cli, connect, sends } = fixture();
  cli.setScenario({ ...scenario, faults: { start: fault.lost, inspect: fault.unavailable } });
  const pending = await (await connect().teams.create(team)).run(goal);
  expect(pending.status).toBe(runStatus.uncertain);
  expect(sends()).toBe(1);
  cli.setScenario(scenario);
  const recovered = await connect().runs.resume(pending.id);
  expect(recovered).toMatchObject({
    id: pending.id,
    status: runStatus.completed,
    result: "Ship after fixing the API tests.",
  });
  expect(recovered.tasks.map((task) => task.agent).toSorted()).toEqual([
    "alex",
    "alex",
    "luna",
    "max",
  ]);
  expect(cli.json(["tasks"])).toHaveLength(4);
  expect(sends()).toBe(4);
});
