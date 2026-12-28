import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

for (const mode of ["legacy", "revoked", "active"] as const)
  test("review worker checks its installation at read time · " + mode, async () => {
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, "../src/worker.ts")],
      target: "bun",
    });
    const dir = mkdtempSync(join(tmpdir(), "gettomo-pr-worker-"));
    const path = join(dir, "test.js");
    const installation = join(dir, "installed.json");
    writeFileSync(installation, "enabled");
    writeFileSync(
      path,
      `
 let reads=0;
 const pulls=Array.from({length:6},(_,index)=>({
   number:index+1,head:{sha:"a".repeat(40)},base:{ref:"main",sha:"b".repeat(40),repo:{full_name:"org/project"}},state:"open",title:"PR "+(index+1)
 }));
 globalThis.fetch=async(url,init)=>{
   postMessage({kind:"read",url,method:init.method});
   if(++reads===1)return Response.json(pulls);
   const n=Number(url.split("/").at(-1));
   if(n)return Response.json({...pulls[n-1],head:{sha:"d".repeat(40)}});
   return Response.json({}, {status:403});
 };
 ` + (await built.outputs[0]!.text()),
    );
    const worker = new Worker(path);
    const send = (data: object) => worker.postMessage({ api: 1, network: "slack", ...data }, []);
    type Card = { id: string; context: string; text: string; replace?: string };
    const cards: Card[] = [];
    const calls: string[] = [];
    const until = async (count: number) => {
      for (let i = 0; i < 200 && cards.length < count; i++) await Bun.sleep(10);
      expect(cards).toHaveLength(count);
      return cards.at(-1)!;
    };
    worker.addEventListener("message", ({ data: m }) => {
      if (m.kind === "checkBinding" && mode !== "legacy") {
        if (mode === "revoked" && calls.length === 1) {
          // Model a positive receipt already in flight while disable commits.
          writeFileSync(installation + ".tmp", "disabled");
          renameSync(installation + ".tmp", installation);
        }
        send({ kind: "receipt", id: m.id, outcome: "sent" });
      }
      if (m.kind === "read") calls.push(m.method + " " + m.url);
      if (m.kind === "post") {
        cards.push(m);
        send({ kind: "receipt", id: m.id, outcome: "sent" });
      }
    });
    const act = (c: Card, action: string) =>
      send({ kind: "message", context: c.context, action, replace: "card" });
    try {
      send({
        kind: "init",
        dataDir: join(dir, "data"),
        ...(mode === "legacy" ? {} : { checkBinding: true }),
      });
      send({ kind: "message", text: "org/project" });
      const ask = await until(1);
      expect(calls).toHaveLength(0);
      act(ask, "allow");
      const first = await until(3);
      if (mode === "revoked") {
        expect(calls).toHaveLength(1);
        return;
      }
      expect(first.text).toContain("1–5 of 6");
      expect(first.text).toContain("changed");
      expect(calls).toHaveLength(7);
      act(first, "next");
      const second = await until(4);
      expect(second.text).toContain("6–6 of 6");
      expect(calls).toHaveLength(7);
      act(second, "refresh");
      const refreshed = await until(6);
      expect(calls).toHaveLength(7);
      expect(
        calls.every((c) => c.startsWith("GET https://api.github.com/repos/org/project/pulls")),
      ).toBe(true);
      act(refreshed, "end");
      expect((await until(7)).text).toContain("Review closed");
      act(refreshed, "refresh");
      expect((await until(8)).text).toContain("expired");
      expect(calls).toHaveLength(7);
      expect(cards.slice(1).every((c) => c.replace === "card")).toBe(true);
    } finally {
      worker.terminate();
      rmSync(dir, { recursive: true, force: true });
    }
  });
