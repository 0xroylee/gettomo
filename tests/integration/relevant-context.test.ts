import { beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runtime } from "../../packages/sdk/src/index.ts";
import { assignmentPlan, buildCli, sandbox } from "./cli-sandbox.ts";

beforeAll(buildCli);

function setup() {
  const s = sandbox();
  s.setup();
  execFileSync("git", ["init", "-q"], { cwd: s.dir });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "base",
    ],
    { cwd: s.dir },
  );
  const limit = (budget: number) =>
    writeFileSync(
      join(s.home, "config.yaml"),
      `runtime: ${runtime.rex}\npromptContextChars: ${budget}\n`,
    );
  return { ...s, limit };
}

test("overflow ranks distinct request terms, breaks ties by recency and emits whole records in source order", () => {
  const s = setup();
  const tie = 'cache "🪴"\\';
  const best = "Redis cache";
  const notes = JSON.stringify([
    { id: 2, note: tie },
    { id: 3, note: best },
  ]);
  const budget = notes.length;
  const entries = [
    "cache cache cache",
    tie,
    best,
    "unrelated",
    "redis cache " + "x".repeat(budget),
  ];
  const memory = entries.map((entry) =>
    `- ${entry}\n  details`.padEnd(Math.floor((budget - 1) / 2), "."),
  );
  writeFileSync(
    join(s.home, "friends", "max", "MEMORY.md"),
    ["# Memory: max", "", ...memory].join("\n"),
  );
  for (const entry of entries) s.json(["notes", "add", entry]);
  const request = "Check CACHE redis";
  s.json(["ask", "max", request]);
  s.limit(budget);
  s.json(["ask", "max", request]);
  s.limit(budget - 1);
  s.json(["ask", "max", request]);
  const [full, exact, smaller] = s.state().messages.map((m) => m.prompt);
  expect(full).toContain("# Memory: max");
  expect(full).toContain(memory.at(-1)!);
  expect(full).not.toContain("omitted");
  expect(exact).toContain(`gettomo memory max.\n${memory[1]}\n${memory[2]}\n\n## Project notes`);
  expect(exact).toContain(`gettomo notes.\n${notes}\n\n## Request\n\n${request}`);
  expect(smaller).toContain(
    JSON.stringify([
      { id: 3, note: best },
      { id: 4, note: entries[3] },
    ]),
  );
});

test("lead and worker use separate topics and private memory stays with its owner", () => {
  const s = setup();
  s.setScenario({
    replies: [
      {
        match: "## Group @engineering",
        text: assignmentPlan([{ member: "max", instructions: "Inspect Redis" }]),
      },
    ],
  });
  s.json(["remember", "alex", "ledger lead secret"]);
  s.json(["remember", "max", "Redis worker private"]);
  s.json(["remember", "max", "ledger older private"]);
  for (const note of ["ledger guidance", "Redis guidance", "recent guidance"])
    s.json(["notes", "add", note]);
  s.limit(40);
  s.json(["ask", "@engineering", "Review ledger"]);
  s.json(["ask", "max", "Please help"]);
  const [lead, worker, synthesis, fallback] = s.state().messages.map((m) => m.prompt);
  expect(lead).toContain("ledger guidance");
  expect(lead).not.toContain("private");
  expect(worker).toContain("Redis worker private");
  expect(worker).toContain("Redis guidance");
  expect(synthesis).not.toContain("Redis worker private");
  expect(fallback).toContain("recent guidance");
  expect(fallback).toContain("ledger older private");
  for (const prompt of [lead, worker, synthesis, fallback])
    expect(prompt).not.toContain("lead secret");
});
