import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { type Run, scriptedCli } from "./scripted-cli.ts";

export { assignmentPlan, type Run } from "./scripted-cli.ts";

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

export const COORDINATOR_REPLY = [
  "I'll ask max to look.",
  "```friends-assignments",
  JSON.stringify({
    assignments: [{ member: "max", instructions: "Check the auth logs for the login failure" }],
  }),
  "```",
].join("\n");

export const sandbox = (
  scenario: Record<string, unknown> = {},
  defaults: Record<string, string> = {},
) => {
  const cli = scriptedCli(bin, scenario, defaults);
  const { dir, scenarioPath, run, env } = cli;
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
  const json = <T = any>(args: ReadonlyArray<string>, expected = 0) => cli.json<T>(args, expected);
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
  return { ...cli, runAsync, json, state, setup };
};
