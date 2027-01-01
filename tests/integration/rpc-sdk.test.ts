import { removeTestDir } from "../support/tmp.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTomoClient } from "../../packages/sdk/src/client.ts";
import GetTomo, {
  status,
  extractTurnAnswer,
  renderTurnChecklist,
  TomoError,
} from "../../packages/sdk/src/index.ts";
import { assignmentPlan, bin, buildCli, sandbox } from "./cli-sandbox.ts";

const repoRoot = join(import.meta.dir, "..", "..");
const cleanups: string[] = [];
const sdkVersion = (
  JSON.parse(readFileSync(join(repoRoot, "packages/sdk/package.json"), "utf8")) as {
    version: string;
  }
).version;

beforeAll(() => {
  buildCli();
  const sdkPkg = spawnSync(process.execPath, ["run", "package:sdk"], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 60_000,
  });
  if (sdkPkg.status !== 0) {
    throw new Error(`package:sdk failed:\n${sdkPkg.stdout}${sdkPkg.stderr}`);
  }
});

afterAll(() => {
  for (const dir of cleanups) removeTestDir(dir);
});

describe("@gettomo/sdk and gettomo rpc e2e", () => {
  test("SDK resume and replay do not invent a rejection for a failed delivery", async () => {
    const fault = { unavailable: "unavailable" } as const;
    const sb = sandbox({ faults: { start: fault.unavailable } });
    cleanups.push(sb.dir);
    sb.setup();
    const tomo = new GetTomo({ cwd: sb.dir, command: [process.execPath, bin], env: sb.env({}) });
    const max = await tomo.agents.retrieve("max");
    const ask = () => max.ask("ping", { idempotencyKey: "failed-start" });
    const first = await ask();
    expect(first.report.error?.code).toBe(fault.unavailable);
    const collected = {
      id: first.id,
      status: status.failed,
      report: { delivery: status.failed, error: null },
    };
    expect(await tomo.agents.resume(first.id)).toMatchObject(collected);
    expect(await ask()).toMatchObject(collected);
    expect(sb.state().messages).toHaveLength(0);
  });

  test("CLI and SDK clear permission errors when collection returns to running", async () => {
    const awaitFault = { permission: "permission", pending: "timeout" } as const;
    const sb = sandbox({ faults: { await: awaitFault.permission } });
    cleanups.push(sb.dir);
    sb.setup();
    const tomo = new GetTomo({ cwd: sb.dir, command: [process.execPath, bin], env: sb.env({}) });
    const max = await tomo.agents.retrieve("max");
    const cli = sb.json(["ask", "max", "ping", "--request-id", "pause-cli"]).task;
    const sdk = await max.ask("ping", { idempotencyKey: "pause-sdk" });
    for (const task of [cli, sdk.report.task]) {
      expect(task).toMatchObject({
        status: status.needsAttention,
        error: expect.stringContaining("permission"),
      });
    }

    const resume = ["resume", String(cli.id)];
    sb.setScenario({ faults: { await: awaitFault.pending } });
    const running = { status: status.running, error: null };
    expect(sb.json(resume).task).toMatchObject(running);
    expect((await tomo.agents.resume(sdk.id)).report.task).toMatchObject(running);

    sb.setScenario({});
    expect(sb.json(resume).task.status).toBe(status.completed);
    expect((await tomo.agents.resume(sdk.id)).status).toBe(status.completed);
    expect(sb.state().messages).toHaveLength(2);
  });

  test("RPC replays a resume follow-up with a lone surrogate", async () => {
    const sb = sandbox({});
    cleanups.push(sb.dir);
    sb.setup();
    const client = createTomoClient({
      cwd: sb.dir,
      command: [process.execPath, bin],
      env: sb.env({}),
    });
    try {
      const base = await client.ask({ target: "max", prompt: "hello", requestId: "initial" });
      const follow = () =>
        client.resume({
          taskId: base.task.id,
          prompt: "more\ud83d",
          requestId: "follow",
        });
      const first = await follow();
      expect(first.task.id).not.toBe(base.task.id);
      expect((await follow()).task.id).toBe(first.task.id);
      expect(sb.state().messages).toHaveLength(2);
    } finally {
      await client.close();
    }
  });

  test("drives catalog, ask, resume, thread, and mid-settlement stop in Bun and isolates --reuse and workspaces", async () => {
    const baseScenario = {
      host: "e2e-host-1",
      replies: [
        {
          match: "Checked API",
          text: "Synthesized team answer from [api.ts](file:///Users/dev/repo/api.ts#L12).",
        },
        {
          match: "Audit login",
          text: assignmentPlan([
            { member: "max", instructions: "Inspect API routes" },
            { member: "luna", instructions: "Compare UI after API", dependsOn: ["max"] },
          ]),
        },
        { match: "Inspect API", text: "Checked API routes." },
        { match: "Follow-up check", text: "Follow-up complete." },
        { match: "Unique xylophone topic", text: "SDK xylophone answer." },
      ],
    };
    const sb = sandbox(baseScenario);
    cleanups.push(sb.dir);
    sb.setup();
    expect(
      sb.run(["create", "luna", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"]).status,
    ).toBe(0);
    expect(
      sb.run(["group", "create", "product", "--lead", "alex", "--members", "alex,max,luna"]).status,
    ).toBe(0);

    const client = createTomoClient({
      cwd: sb.dir,
      hostId: "e2e-host-1",
      command: [process.execPath, bin],
      env: sb.env({}),
    });

    try {
      const [cat1, cat2] = await Promise.all([client.catalog(), client.catalog()]);
      expect(cat1.host).toBe("e2e-host-1");
      expect(cat2.friends.map((f) => f.name)).toEqual(["alex", "luna", "max"]);

      // Direct turn with distinctive topic must NOT be reused by CLI --reuse
      const direct = await client.ask({
        target: "luna",
        prompt: "Unique xylophone topic investigation",
        requestId: "direct-xylophone-1",
      });
      expect(direct.task.status).toBe("completed");
      expect(direct.task.requestId).toBe("sdk:direct-xylophone-1");

      const cliReuse = sb.json<{ task: { agentId: string } }>([
        "ask",
        "luna",
        "Unique xylophone topic follow-on",
        "--reuse",
      ]);
      expect(cliReuse.task.agentId).not.toBe(direct.task.agentId);

      // Start @product group turn with wait:false, then settle with max rejected so dependent luna stays unsent
      const started = await client.ask({
        target: "@product",
        prompt: "Audit login flow",
        requestId: "group-stop-1",
        wait: false,
      });
      expect(started.task.status).toBe("running");

      sb.setScenario({ ...baseScenario, rejectWorkers: ["max"] });
      const midSettlement = await client.resume({ taskId: started.task.id });
      expect(midSettlement.task.status).toBe("completed");

      const stopped = await client.stop(started.task.id);
      expect(stopped.interrupted).toBe(false);
      expect(stopped.cancelled).toEqual([2]);

      sb.setScenario(baseScenario);
      const settled = await client.resume({ taskId: started.task.id });
      expect(renderTurnChecklist(settled, { stopped: true })).toContain("⏹ Luna · cancelled");

      // Send a follow-up on the direct session and inspect thread
      const follow = await client.resume({
        taskId: direct.task.id,
        prompt: "Follow-up check",
        requestId: "direct-follow-1",
      });
      expect(follow.task.kind).toBe("followup");
      expect(extractTurnAnswer(follow)).toBe("Follow-up complete.");

      const thread = await client.thread(direct.task.id);
      expect(thread.turns).toHaveLength(2);
      expect(thread.turns[1]?.reply).toBe("Follow-up complete.");

      // Off-workspace client cannot read, resume, stop, or replay ask
      const otherWorkspace = join(sb.dir, "other-workspace");
      mkdirSync(otherWorkspace, { recursive: true });
      const offClient = createTomoClient({
        cwd: otherWorkspace,
        command: [process.execPath, bin],
        env: sb.env({}),
      });
      try {
        await expect(offClient.thread(direct.task.id)).rejects.toMatchObject({ code: "conflict" });
        await expect(offClient.resume({ taskId: direct.task.id })).rejects.toMatchObject({
          code: "conflict",
        });
        await expect(offClient.stop(direct.task.id)).rejects.toMatchObject({ code: "conflict" });
        await expect(
          offClient.ask({
            target: "luna",
            prompt: "Unique xylophone topic investigation",
            requestId: "direct-xylophone-1",
          }),
        ).rejects.toMatchObject({ code: "conflict" });
      } finally {
        await offClient.close();
      }
    } finally {
      await client.close();
    }

    // Corrupt friends.db is refused with blocked and left byte-identical
    const dbPath = join(sb.home, "friends.db");
    const damagedBytes = Buffer.from("not-a-sqlite-file-at-all", "utf8");
    writeFileSync(dbPath, damagedBytes);
    const blockedClient = createTomoClient({
      cwd: sb.dir,
      command: [process.execPath, bin],
      env: sb.env({}),
    });
    let caught: unknown;
    try {
      await blockedClient.thread(1);
    } catch (err) {
      caught = err;
    } finally {
      await blockedClient.close();
    }
    expect(caught).toBeInstanceOf(TomoError);
    expect((caught as TomoError).code).toBe("blocked");
    expect((caught as TomoError).message).not.toContain(sb.home);
    expect(readFileSync(dbPath)).toEqual(damagedBytes);
  });

  test("corrupt config is blocked through the real SDK", async () => {
    const sb = sandbox({});
    cleanups.push(sb.dir);
    sb.setup();
    writeFileSync(join(sb.home, "config.yaml"), "runtime: [invalid\n");
    const client = createTomoClient({
      cwd: sb.dir,
      command: [process.execPath, bin],
      env: sb.env({}),
    });
    try {
      await expect(
        client.ask({ target: "max", prompt: "hi", requestId: "corrupt" }),
      ).rejects.toMatchObject({ code: "blocked" });
    } finally {
      await client.close();
    }
  });

  test("unpacks the SDK tarball, passes strict NodeNext tsc --noEmit, and runs under real Node.js", () => {
    const sb = sandbox({
      host: "node-host-1",
      replies: [
        {
          match: "Hello from Node",
          text: 'Node reply referencing file:///Users/node/app/server.ts#L9.\n```friends-assignments\n{"x":1}',
        },
      ],
    });
    cleanups.push(sb.dir);
    sb.setup();

    const tarball = join(repoRoot, "dist", "release", `gettomo-sdk-${sdkVersion}.tgz`);
    const meta = join(repoRoot, "dist", "release", `gettomo-sdk-${sdkVersion}.json`);
    expect(existsSync(tarball)).toBe(true);
    expect(existsSync(meta)).toBe(true);

    // Unpack the actual release tarball into an isolated external consumer project
    const consumerDir = join(sb.dir, "external-consumer");
    const pkgDest = join(consumerDir, "node_modules", "@gettomo", "sdk");
    mkdirSync(pkgDest, { recursive: true });
    const untar = spawnSync("tar", ["-xzf", tarball, "--strip-components=1", "-C", pkgDest], {
      encoding: "utf8",
    });
    if (untar.status !== 0) {
      throw new Error(`Failed to unpack SDK tarball:\n${untar.stderr}`);
    }

    writeFileSync(
      join(consumerDir, "package.json"),
      JSON.stringify({ name: "sdk-consumer-test", private: true, type: "module" }, null, 2),
    );
    writeFileSync(
      join(consumerDir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            lib: ["ES2022"],
            module: "NodeNext",
            moduleResolution: "NodeNext",
            types: [],
            strict: true,
            skipLibCheck: false,
            noEmit: true,
          },
          include: ["consumer.ts"],
        },
        null,
        2,
      ),
    );

    const consumerTs = `
      import GetTomo, { type Run, extractTurnAnswer } from "@gettomo/sdk";
      export async function runCheck(cwd: string, bunPath: string, cliPath: string): Promise<string> {
        const tomo = new GetTomo({ cwd, command: [bunPath,cliPath] });
        const max = await tomo.agents.retrieve("max");
        const reply = await max.ask("Hello from Node");
        const team = await tomo.teams.create({name:"team",lead:"alex",agents:{alex:"Lead",max:{role:"Review"}}});
        const run: Run = await team.run("Review");
        await run.resume();
        return extractTurnAnswer(reply.report);
      }
    `;
    writeFileSync(join(consumerDir, "consumer.ts"), consumerTs);

    const tscBin = join(repoRoot, "node_modules", ".bin", "tsc");
    const typecheck = spawnSync(tscBin, ["-p", join(consumerDir, "tsconfig.json")], {
      cwd: consumerDir,
      encoding: "utf8",
      timeout: 30_000,
    });
    if (typecheck.status !== 0) {
      throw new Error(`Consumer NodeNext tsc failed:\n${typecheck.stdout}${typecheck.stderr}`);
    }

    const driverMjs = `
      import GetTomo, * as sdk from "@gettomo/sdk";
      for (const removed of ["createTomoClient","bot","space","goal","sequence","branch","parallel"]) {
        if(removed in sdk) throw new Error("Obsolete public export "+removed);
      }
      const tomo = new GetTomo({
        cwd: ${JSON.stringify(sb.dir)},
        hostId:"node-host-1",
        command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(bin)}],
      });
      const max=await tomo.agents.retrieve("max");
      const {report:turn,id}=await max.ask("Hello from Node",{idempotencyKey:"node-req-1"});
      const thread=await tomo.agents.history(id);
      console.log(JSON.stringify({
        runtime: process.release.name,
        host: turn.task.host,
        answer: sdk.extractTurnAnswer(turn),
        checklist: sdk.renderTurnChecklist(turn),
        chunks: sdk.splitMessage(sdk.extractTurnAnswer(turn), 64).length,
        turns: thread.turns.length,
      }));
    `;
    writeFileSync(join(consumerDir, "driver.mjs"), driverMjs);

    const nodeRes = spawnSync("node", [join(consumerDir, "driver.mjs")], {
      cwd: consumerDir,
      env: sb.env({}),
      encoding: "utf8",
      timeout: 30_000,
    });
    if (nodeRes.status !== 0) {
      throw new Error(`Node SDK execution failed:\n${nodeRes.stdout}${nodeRes.stderr}`);
    }
    const output = JSON.parse(nodeRes.stdout.trim()) as Record<string, unknown>;
    expect(output["runtime"]).toBe("node");
    expect(output["host"]).toBe("node-host-1");
    expect(output["answer"]).toBe("Node reply referencing `server.ts:9`.");
    expect(output["checklist"]).toBe("✓ Max · #1 completed");
    expect(output["turns"]).toBe(1);
  });
});
