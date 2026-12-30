import { beforeAll, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import GetTomo, { runtime, status } from "../../packages/sdk/src/index.ts";
import { bin, buildCli } from "./cli-sandbox.ts";
import { paseoDaemon } from "./paseo-daemon.ts";
import { goal, team } from "./team-scenario.ts";
import { setup } from "./terminal-sandbox.ts";

beforeAll(buildCli);

for (const host of [runtime.orca, runtime.paseo]) {
  test(`SDK recovers a background team run on ${host} without dispatching twice`, async () => {
    const fixture = setup(host);
    const daemon = host === runtime.paseo ? paseoDaemon(fixture.home) : undefined;
    try {
      const options = {
        command: [bin] as const,
        cwd: fixture.dir,
        env: fixture.env,
        runtime: host,
        paseoUrl: daemon?.GETTOMO_PASEO_URL,
        model: "codex/test-model",
      };
      const review = await new GetTomo(options).teams.create({ ...team, name: "review" });
      const idempotencyKey = "review-42";
      const started = await review.run(goal, { idempotencyKey, wait: false });
      expect(started.status).toBe(status.running);
      if (daemon) daemon.calls[0]!.reply = "verified result";

      const reopened = new GetTomo(options);
      const saved = await reopened.runs.retrieve(started.id);
      const completed = await saved.resume();
      expect(completed).toMatchObject({
        id: started.id,
        status: status.completed,
        result: "verified result",
      });
      const sameTeam = await reopened.teams.retrieve(review.name);
      expect((await sameTeam.run(goal, { idempotencyKey })).id).toBe(started.id);
      expect(daemon?.calls ?? fixture.calls()).toHaveLength(1);
    } finally {
      await daemon?.server.stop(true);
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  }, 30000);
}
