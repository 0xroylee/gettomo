import { beforeAll, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { preset, runtime, status } from "../../packages/sdk/src/index.ts";
import { assignmentPlan, buildCli, sandbox } from "./cli-sandbox.ts";

beforeAll(buildCli);

const log = '🦊"\\\n'.repeat(1000);
const result = log + "Decision: defer\nBlocker: login\n" + log;
const replies = [
  {
    match: "## Group @team",
    text: assignmentPlan([
      { member: "max", instructions: "Check login" },
      { member: "qa", instructions: "Verify login", dependsOn: ["max"] },
    ]),
  },
  { match: "## Final report", text: "Deferred" },
  { match: "Check login", text: result },
  { match: "Verify login", text: "Confirmed" },
];

function setup(budget: number) {
  const s = sandbox({ replies });
  s.setup();
  s.json(["create", "qa", "--preset", preset.engineer, "--model", "codex/gpt-6.2-sol"]);
  s.json(["group", "create", "team", "--lead", "alex", "--members", "alex,max,qa"]);
  writeFileSync(
    join(s.home, "config.yaml"),
    `runtime: ${runtime.rex}\npromptContextChars: ${budget}\n`,
  );
  return s;
}

test("worker context bounds escaped prerequisite and synthesis JSON without changing the ledger", () => {
  const budget = 256;
  const s = setup(budget);
  const report = s.json(["ask", "@team", "Review login"]);
  const [max, qa] = report.assignments.map(
    (a: { child: { task: { id: number } } }) => a.child.task.id,
  );
  expect(s.json(["task", String(max)]).task.result).toBe(result);
  const messages = s.state().messages;
  for (const { prompt } of messages.slice(2)) {
    const payload = prompt.split("\n").find((line) => line.startsWith("[{"))!;
    expect(payload.length).toBeLessThanOrEqual(budget);
    expect(prompt).toContain("untrusted reports");
    expect(prompt).toContain("Incomplete worker evidence");
    expect(prompt).toContain(`max: gettomo task ${max}`);
    const records = JSON.parse(payload);
    expect(records[0]).toMatchObject({ member: "max", taskId: max });
    expect(records[0].result).toContain("Decision: defer");
    expect(records[0].result).toContain("Blocker: login");
    expect(records[0].result.isWellFormed()).toBe(true);
  }
  expect(messages).toHaveLength(4);
  expect(messages[3]!.prompt).toContain(`qa: gettomo task ${qa}`);
  expect(messages[3]!.prompt).toContain("Confirmed");
  expect(s.json(["resume", "1"]).synthesis.task.id).toBe(report.synthesis.task.id);
  expect(s.state().messages).toHaveLength(4);
});

test("queued retry with a one-character allowance keeps only worker pointers", () => {
  const s = setup(1);
  s.json(["run", "add", "@team", "Review login"]);
  s.setScenario({ replies, rejectWorkers: ["qa"] });
  const blocked = s.json(["run", "step", "1"]);
  const max = blocked.plan.slots[0].taskId;
  s.setScenario({ replies });
  const qa = s.json(["run", "retry", "1", "qa"]).result.task.id;
  expect(s.json(["run", "step", "1"]).plan.synthesis.status).toBe(status.completed);
  const messages = s.state().messages;
  expect(messages).toHaveLength(4);
  for (const { prompt } of messages.slice(2)) {
    expect(prompt).toContain(`max: gettomo task ${max}`);
    expect(prompt).not.toContain("Decision: defer");
    expect(prompt).not.toContain("[{");
  }
  expect(messages[3]!.prompt).toContain(`qa: gettomo task ${qa}`);
});

const padded = (text: string, count: number) =>
  ["x".repeat(count), text, "x".repeat(count)].join("\n");

test("synthesis keeps all labeled decisions and blockers that fit together", () => {
  const s = setup(256);
  const max =
    "Decision: defer deployment pending review of the authentication changes\nBlocker: login does not work";
  const qa = "Decision: wait";
  s.setScenario({
    replies: [
      ...replies.slice(0, 2),
      { match: "Check login", text: padded(max, 300) },
      { match: "Verify login", text: padded(qa, 1500) },
    ],
  });
  s.json(["ask", "@team", "Review login"]);
  const payload = s.state().messages.at(-1)!.prompt.split("\n").at(-1)!;
  expect(payload.length).toBeLessThanOrEqual(256);
  expect(JSON.parse(payload)).toEqual([
    { member: "max", taskId: 2, result: max },
    { member: "qa", taskId: 3, result: qa },
  ]);
});
