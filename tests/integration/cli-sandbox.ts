import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Drives the built `gettomo` executable against the scripted runtime: no daemon, no credentials.
 * Each test gets its own data directory, working directory and runtime state.
 */
const repo = join(import.meta.dir, "..", "..");
export const bin = join(repo, "apps", "cli", "dist", "gettomo.js");

export const buildCli = () => {
  const build = spawnSync("bun", ["run", "build"], {
    cwd: join(repo, "apps", "cli"),
    encoding: "utf8",
    timeout: 60_000,
  });
  if (build.status !== 0) throw new Error(`CLI build failed:\n${build.stdout}${build.stderr}`);
};

export interface Run {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export const COORDINATOR_REPLY = [
  "I'll ask max to look.",
  "```friends-assignments",
  JSON.stringify({
    assignments: [{ member: "max", instructions: "Check the auth logs for the login failure" }],
  }),
  "```",
].join("\n");

export const sandbox = (scenario: Record<string, unknown> = {}) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "friends-e2e-")));
  const home = join(dir, "home");
  const scenarioPath = join(dir, "scenario.json");
  const setScenario = (value: Record<string, unknown>) =>
    writeFileSync(scenarioPath, JSON.stringify(value));
  setScenario(scenario);
  const env = (extra: Record<string, string>) => ({
    PATH: process.env["PATH"] ?? "",
    HOME: dir,
    GETTOMO_HOME: home,
    GETTOMO_RUNTIME: "scripted",
    GETTOMO_SCRIPTED_SCENARIO: scenarioPath,
    ...extra,
  });
  const run = (args: ReadonlyArray<string>, extra: Record<string, string> = {}): Run => {
    const result = spawnSync(bin, args, {
      cwd: dir,
      env: env(extra),
      encoding: "utf8",
      timeout: 30_000,
    });
    if (result.error) throw result.error;
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  const runAsync = async (args: ReadonlyArray<string>): Promise<Run> => {
    const child = Bun.spawn([bin, ...args], {
      cwd: dir,
      env: env({}),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { status, stdout, stderr };
  };
  const json = <T = any>(args: ReadonlyArray<string>, expected = 0): T => {
    const result = run([...args, "--json"]);
    if (result.status !== expected) {
      throw new Error(
        `gettomo ${args.join(" ")} exited ${result.status}:\n${result.stdout}${result.stderr}`,
      );
    }
    return JSON.parse(result.stdout) as T;
  };
  /** Rows the scripted runtime recorded: what each session actually received. */
  const state = () => {
    const db = new Database(`${scenarioPath}.state.db`, { readonly: true });
    try {
      return {
        answers: db.query("SELECT request,decision FROM answers").all(),
        inspected: db
          .query<{ request: string }, []>("SELECT request FROM inspections")
          .all()
          .map((r) => r.request),
        agents: db.query("SELECT id, model FROM agents ORDER BY created_at").all() as Array<{
          id: string;
          model: string;
        }>,
        messages: db.query("SELECT agent_id, prompt FROM messages ORDER BY seq").all() as Array<{
          agent_id: string;
          prompt: string;
        }>,
      };
    } finally {
      db.close();
    }
  };
  const setup = () => {
    expect(run(["init"]).status).toBe(0);
    expect(
      run(["create", "alex", "--preset", "manager", "--model", "claude/claude-opus-5-5"]).status,
    ).toBe(0);
    expect(
      run(["create", "max", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"]).status,
    ).toBe(0);
    expect(
      run(["group", "create", "engineering", "--lead", "alex", "--members", "alex,max"]).status,
    ).toBe(0);
  };
  return { dir, home, scenarioPath, setScenario, run, runAsync, json, state, setup, env };
};

export const assignmentPlan = (assignments: unknown[]) =>
  "Plan\n```friends-assignments\n" + JSON.stringify({ synthesize: true, assignments }) + "\n```";
