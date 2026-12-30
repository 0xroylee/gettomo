import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { delivery, runtime, type Binding } from "../src/delivery.ts";

for (const host of Object.values(runtime)) {
  test(host + " collects the same builder even if a renewal fails during handoff", async () => {
    const home = mkdtempSync(join(tmpdir(), "factory-handoff-"));
    const cli = join(home, "cli.js");
    const lease = join(home, "lease");
    const abort = new AbortController();
    const record: Binding = { id: "1", runtime: host, key: "test", token: "test" };
    try {
      writeFileSync(lease, new Date(Date.now() + 30000).toISOString());
      // A short wait returns running. Ownership is lost as the next waiter starts.
      writeFileSync(
        cli,
        `
        import { appendFileSync, existsSync } from "node:fs";
        const [, , cmd, target] = process.argv;
        if (process.argv.includes("--no-wait")) process.exit(2);
        appendFileSync("calls", cmd + " " + target + " " + existsSync(process.env.GETTOMO_EDIT_LEASE) + "\\n");
        console.log(JSON.stringify({task:{id:42,friend:"max",status:"running"}}));
      `,
      );
      let renewals = 0;
      let saved: number | undefined;
      const flow = delivery(
        { cli, home, once: true, runtime: host },
        {
          checkout: home,
          channel: "dev",
          repo: "acme/demo",
          base: "main",
          owner: "owner",
          builder: "max",
          reviewer: "qa",
          checks: ["true"],
        },
        record,
        () => {
          saved = record.build;
        },
        async () => {
          if (++renewals < 3) return;
          rmSync(lease);
          abort.abort();
          throw Error("lost");
        },
        abort.signal,
        lease,
        () => {
          throw Error("unexpected publication");
        },
      );
      await expect(flow.prepare("fix")).rejects.toThrow(
        "stop unconfirmed. Inspect gettomo task 42",
      );
      expect(saved).toBe(42);
      expect(readFileSync(join(home, "calls"), "utf8").trim().split("\n")).toEqual([
        "ask max true",
        "resume 42 true",
        "resume 42 false",
      ]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}
