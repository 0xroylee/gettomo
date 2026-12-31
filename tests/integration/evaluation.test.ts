import { Database } from "bun:sqlite";
import { beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sessionAccess } from "../../packages/core/src/index.ts";
import { buildCli, sandbox, COORDINATOR_REPLY } from "./cli-sandbox.ts";

beforeAll(buildCli);

const bench = ["bench", "private question", "--friends", "max,alex"];

test("bench checks replies in fresh directories and never prints the prompt or reply", () => {
  const s = sandbox({ replies: [{ match: "", text: "private answer $(exit 2)" }] });
  try {
    s.setup();
    const report = s.json([
      ...bench,
      "--check",
      "test ! -e marker && touch marker && grep -Fq 'private answer'",
    ]);
    expect(report.access).toBe(sessionAccess.readOnly);
    expect(report.trials).toHaveLength(2);
    for (const trial of report.trials) {
      expect(trial).toMatchObject({
        outcome: "pass",
        retries: 0,
        changedFiles: null,
        checkExitCode: 0,
      });
      expect(trial.wallMs).toBeGreaterThanOrEqual(0);
    }
    expect(JSON.stringify(report)).not.toContain("private");
    expect(existsSync(join(s.dir, "marker"))).toBe(false);
    const { messages } = s.state();
    expect(new Set(messages.map((m) => m.agent_id)).size).toBe(2);
    expect(messages.every((m) => m.prompt.includes("private question"))).toBe(true);
    s.setScenario({
      replies: [
        { match: "You are max,", text: "pass" },
        { match: "", text: "fail" },
      ],
    });
    const mixed = s.json([...bench, "--check", "grep -qx pass"], 1);
    expect(mixed.trials.map((t: { outcome: string }) => t.outcome)).toEqual(["pass", "fail"]);
    const failed = s.json([...bench, "--check", "echo secret >&2; exit 7"], 1);
    expect(failed.trials.map((t: { checkExitCode: number }) => t.checkExitCode)).toEqual([7, 7]);
    expect(failed.trials[0].outcome).toBe("fail");
    expect(s.run(bench).stdout).toContain("unchecked");
    expect(s.state().agents).toHaveLength(8);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("bench preflights the full roster and skips checks on incomplete turns", () => {
  const s = sandbox({ faults: { await: "timeout" } });
  try {
    s.setup();
    for (const names of ["max", "max,max", "max,@engineering", "max,"]) {
      expect(s.run(["bench", "request", "--friends", names]).status).toBe(2);
    }
    expect(s.run(["bench", "request", "--friends", "max,missing"]).status).toBe(3);
    expect(s.run([...bench, "--edit"]).status).toBe(6);
    const check = join(s.dir, "ran");
    const report = s.json([...bench, "--check", `touch "${check}"`], 1);
    expect(report.trials).toHaveLength(2);
    expect(report.trials[0].outcome).toBe("incomplete");
    expect(existsSync(check)).toBe(false);
    expect(s.state().messages).toHaveLength(2);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("optimize scopes evidence, redacts content and leaves profiles and ledger unchanged", () => {
  const s = sandbox({ replies: [{ match: "## Group @engineering", text: COORDINATOR_REPLY }] });
  try {
    s.setup();
    for (let i = 0; i < 4; i++) s.json(["ask", "max", "secret prompt"]);
    s.json(["ask", "@engineering", "delegate"]);
    const path = join(s.home, "friends.db");
    const memory = join(s.home, "friends", "max", "MEMORY.md");
    writeFileSync(memory, "- 2025-01-01: secret note\n- 2025-02-02: secret note\n", {
      mode: 0o600,
    });
    {
      using db = new Database(path);
      db.run(
        "UPDATE tasks SET status='failed', result=NULL, error='secret error' WHERE id IN (1,2) OR kind='delegated'",
      );
      db.run("UPDATE receipts SET attempts=2 WHERE task_id=1");
      db.run(
        "UPDATE tasks SET status='running', result=NULL, updated_at='2020-01-01T00:00:00Z' WHERE id=3",
      );
      db.run("UPDATE sessions SET model='claude/claude-opus-5-5' WHERE task_id=4");
    }
    const files = [
      memory,
      join(s.home, "friends", "max", "ROLE.md"),
      join(s.home, "friends", "max", "friend.yaml"),
      path,
    ];
    const before = files.map((p) => readFileSync(p));
    const report = s.json(["optimize", "max"]);
    expect(report.applied).toBe(false);
    expect(JSON.stringify(report)).not.toContain("secret");
    expect(report.friends).toHaveLength(1);
    const max = report.friends[0];
    expect(max.evidence).toMatchObject({ possibleStalls: [3], retried: [1] });
    expect(max.evidence.failed).toEqual([1, 2, 6]);
    for (const file of ["ROLE.md", "projects.db", "MEMORY.md", "friend.yaml"])
      expect(max.proposals.map((p: { file: string }) => p.file)).toContain(file);
    expect(s.json(["optimize", "@engineering"]).friends[0].evidence.failed).toEqual([6]);
    expect(s.json(["optimize", "alex"]).friends).toEqual([]);
    expect(s.run(["optimize"]).stdout).toContain("No changes applied");
    expect(s.run(["optimize", "--approve", "all"]).status).toBe(2);
    expect(files.map((p) => readFileSync(p))).toEqual(before);
    expect(s.state().messages).toHaveLength(6);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test.each([
  ["receipt status", "UPDATE receipts SET status=?"],
  ["session origin", "UPDATE sessions SET origin=?"],
  ["session runtime", "UPDATE sessions SET runtime=?"],
])(
  "optimize blocks damaged %s without disclosing its value or rewriting the ledger",
  (_field, update) => {
    const s = sandbox();
    try {
      s.setup();
      s.json(["ask", "max", "inspect the checkout"]);
      const path = join(s.home, "friends.db");
      const marker = "private-corrupt-value";
      {
        using db = new Database(path);
        db.run(update, [marker]);
      }
      const before = readFileSync(path);
      for (const json of [false, true]) {
        const result = s.run(json ? ["optimize", "--json"] : ["optimize"]);
        expect(result.status).toBe(4);
        expect(result.stderr).toContain("unreadable");
        expect(result.stderr).not.toContain(marker);
        expect(result.stdout).not.toContain(marker);
        if (json) expect(JSON.parse(result.stdout).error.code).toBe("blocked");
        else expect(result.stdout).toBe("");
        expect(readFileSync(path)).toEqual(before);
      }
    } finally {
      rmSync(s.dir, { recursive: true, force: true });
    }
  },
);
