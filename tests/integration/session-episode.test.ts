import { beforeAll, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { status } from "../../packages/sdk/src/index.ts";
import { buildCli, sandbox } from "./cli-sandbox.ts";

beforeAll(buildCli);

const goal = "Map sapphire favicon caching";
const latest = "Compare amber palette variants";
const topic = "sapphire favicon";

function conversation(s: ReturnType<typeof sandbox>, requestId?: string) {
  const first = s.json(["ask", "max", goal]).task;
  const focus = s.json([
    "resume",
    String(first.id),
    latest,
    ...(requestId ? ["--request-id", requestId] : []),
  ]).task;
  let head = focus;
  for (const prompt of [
    "continue 10",
    "please continue",
    "go on",
    "next",
    "keep going",
    "continue",
  ])
    head = s.json(["resume", String(head.id), prompt]).task;
  return { first, focus, head };
}

test("local episode restores the goal and latest objective across restarts without reading reply or memory into topics", () => {
  const s = sandbox({ replies: [{ match: "", text: "hydrangea craters" }] });
  s.setup();
  s.json(["remember", "max", "eagle constellation"]);
  const { first, focus, head } = conversation(s);
  const [live] = s.json(["sessions", "--live"]);
  expect(live).toMatchObject({
    taskId: head.id,
    taskStatus: status.completed,
    episode: {
      turns: 8,
      goal: { taskId: first.id, prompt: goal },
      latest: { taskId: focus.id, prompt: latest },
    },
  });
  for (const text of [goal, latest]) {
    expect(live.summary).toContain(text);
    expect(s.json(["sessions", "--search", text])).toEqual([live]);
  }
  for (const query of ["hydrangea craters", "eagle constellation"]) {
    expect(JSON.stringify(live)).not.toContain(query);
    expect(s.json(["route", "max", query]).decision).toBe("none");
  }
  for (const query of [topic, "amber palette"]) {
    expect(s.json(["suggest", query])).toMatchObject({ decision: "session", taskId: head.id });
    expect(s.json(["route", "max", query]).match.taskId).toBe(head.id);
  }
  expect(s.json(["route", "max", "sapphire amber"]).decision).toBe("none");
  expect(s.json(["route", "max", "sapphire"]).decision).toBe("none");
  expect(s.state().messages).toHaveLength(8);
  const ask = ["ask", "max", topic, "--reuse", "--request-id", "recover"];
  const sent = s.json(ask).task;
  expect(sent).toMatchObject({ agentId: first.agentId, parentId: head.id });
  expect(s.json(ask).task.id).toBe(sent.id);
  expect(s.state().messages).toHaveLength(9);
});

test("equally strong older objectives stay ambiguous and yield to fresh matches", () => {
  const s = sandbox();
  s.setup();
  conversation(s);
  conversation(s);
  expect(s.json(["route", "max", topic]).decision).toBe("ambiguous");
  expect(s.run(["ask", "max", topic, "--reuse"]).status).toBe(5);
  expect(s.state().messages).toHaveLength(16);
  const fresh = s.json(["ask", "max", topic]).task;
  expect(s.json(["route", "max", topic]).match.taskId).toBe(fresh.id);
  expect(
    s.json(["sessions", "--live"]).find((row: { taskId: number }) => row.taskId === fresh.id)
      .episode,
  ).toBeUndefined();
});

test("adapter turns disqualify local episode recovery", () => {
  const s = sandbox();
  s.setup();
  conversation(s, "sdk:other");
  expect(s.json(["sessions", "--live"])[0].episode).toBeUndefined();
  expect(s.json(["sessions", "--search", latest])).toEqual([]);
  expect(s.json(["route", "max", "amber palette"]).decision).toBe("none");
});

test("a brief generic follow-up keeps the owner goal, trims safely and keeps headless views redacted", () => {
  const s = sandbox();
  s.setup();
  const longGoal = "zephyr ledger".padEnd(159, "x") + "🌿";
  appendFileSync(join(s.home, "friends", "max", "friend.yaml"), "\nskills: [secret-marker]\n");
  const skill = join(s.home, "skills", "secret-marker");
  mkdirSync(skill, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(skill, "SKILL.md"),
    "---\nname: secret-marker\ndescription: Local procedure\n---\nPrivate procedure\n",
    { mode: 0o600 },
  );
  s.json(["ask", "max", "--skill", "secret-marker", longGoal]);
  s.json(["resume", "1", "继续"]);
  const [live] = s.json(["sessions", "--live"]);
  expect(live.episode.goal.prompt).toBe(longGoal.slice(0, 159));
  expect(live.summary).toBe(live.episode.goal.prompt);
  const panel = s.json(["panel"]);
  expect(panel.sessions[0].taskId).toBe(2);
  expect(JSON.stringify(panel)).not.toContain("zephyr");
  expect(panel.sessions[0].episode).toBeUndefined();
});

test("episode counts confirmed sends and follows receipt order on a late retry", () => {
  const s = sandbox();
  s.setup();
  s.json(["ask", "max", goal]);
  const retry = ["resume", "1", latest, "--request-id", "delayed"];
  s.setScenario({ faults: { send: "rejected" } });
  expect(s.run(retry).status).toBe(1);
  expect(s.run(["resume", "1", "rejected payment"]).status).toBe(1);
  s.setScenario({});
  let head = 1;
  for (const prompt of ["billing invoices", "continue", "continue", "continue"]) {
    head = s.json(["resume", String(head), prompt]).task.id;
  }
  expect(s.json(retry).task.id).toBe(2);
  expect(s.json(["sessions", "--live"])[0]).toMatchObject({
    taskId: 2,
    episode: { turns: 6, goal: { taskId: 1 }, latest: { taskId: 2, prompt: latest } },
  });
  expect(s.json(["route", "max", "rejected payment"]).decision).toBe("none");
});

function olderGoal(
  s: ReturnType<typeof sandbox>,
  prompt: string,
  count = 5,
  followup = "continue",
) {
  let head = s.json(["ask", "max", prompt]).task;
  for (let i = 0; i < count; i++) head = s.json(["resume", String(head.id), followup]).task;
  return head;
}

test.each([
  [5, "continue"],
  [4, "amber palette"],
] as const)(
  "a stronger busy historical match after %i completed follow-ups blocks the idle runner-up until collection",
  (count, followup) => {
    const s = sandbox();
    s.setup();
    const request = "sapphire favicon caching";
    const a = olderGoal(s, request, count, followup);
    const busy = s.json(["resume", String(a.id), "continue", "--no-wait"]).task;
    expect(busy.status).toBe(status.running);
    olderGoal(s, "sapphire favicon layout");
    const route = ["route", "max", request];
    expect(s.json(route)).toMatchObject({ decision: "blocked", match: { taskId: busy.id } });
    expect(s.run(["ask", "max", request, "--reuse"]).status).toBe(5);
    expect(s.state().messages).toHaveLength(8 + count);
    s.json(["resume", String(busy.id)]);
    expect(s.json(route)).toMatchObject({ decision: "reuse", match: { taskId: busy.id } });
  },
);

test("historical objectives exclude continuation words from reuse evidence", () => {
  const s = sandbox();
  s.setup();
  const a = olderGoal(s, "Keep going with sapphire favicon");
  for (const input of ["keep going", "keep going sapphire"]) {
    expect(s.json(["route", "max", input]).decision).toBe("none");
  }
  expect(s.json(["route", "max", "keep going sapphire favicon"])).toMatchObject({
    decision: "reuse",
    match: { taskId: a.id },
    candidates: [{ matched: ["sapphire", "favicon"] }],
  });
  expect(s.json(["ask", "max", "keep going", "--reuse"]).task.parentId).toBeNull();
});
