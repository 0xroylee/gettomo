import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPanel } from "../server/runner";
import { action } from "../shared/contracts";

test("host runner separates flags from user text and projects only panel data", async () => {
  const dir = mkdtempSync(join(tmpdir(), "panel-"));
  const original = process.env["GETTOMO_BIN"];
  try {
    const binary = join(dir, "gettomo");
    process.env["GETTOMO_BIN"] = binary;
    await expect(runPanel(dir, "host", { kind: "list" })).rejects.toThrow();
    writeFileSync(
      binary,
      `#!/usr/bin/env bun
const args=process.argv.slice(2);
if(args[0]!=="panel" || args[3]!=="host" || args.at(-3)!=="--" || args.at(-2)!=="max" || args.at(-1)!=="--home not-a-path")process.exit(1);
console.log(JSON.stringify({targets:[{name:"max",detail:"worker",memory:"private"}],sessions:[],receipt:null,extra:"secret"}))`,
      { mode: 0o700 },
    );
    const data = await runPanel(dir, "host", {
      kind: "ask",
      target: "max",
      prompt: "--home not-a-path",
      requestId: crypto.randomUUID(),
    });
    expect(data.targets).toEqual([{ name: "max", detail: "worker" }]);
    expect(JSON.stringify(data)).not.toMatch(/private|secret/);
    expect(
      action.safeParse({ kind: "ask", target: "--home", prompt: "text", requestId: data.requestId })
        .success,
    ).toBe(false);
  } finally {
    if (original === undefined) delete process.env["GETTOMO_BIN"];
    else process.env["GETTOMO_BIN"] = original;
    rmSync(dir, { recursive: true, force: true });
  }
});
