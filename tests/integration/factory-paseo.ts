import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { paseoDaemon } from "./paseo-daemon.ts";

const dir: string = workerData;
const scenario = join(dir, "scenario.json");
const daemon = paseoDaemon(join(dir, "home"), (prompt, cwd, editable, sid, followup, args) => {
  const flags = existsSync(scenario) ? JSON.parse(readFileSync(scenario, "utf8")) : {};
  const resume = followup ? sid : null;
  appendFileSync(join(dir, "turns"), JSON.stringify({ prompt, cwd, sid, resume, args }) + "\n");
  const write = /WRITE (\S+)/.exec(prompt);
  if (editable && write) writeFileSync(join(cwd, "a.txt"), write[0]);
  if (editable && resume && flags.FIX_ON_REPAIR)
    writeFileSync(join(cwd, "a.txt"), "WRITE fixed by repair");
  const review = /Review candidate ([a-f0-9]{40,64})/.exec(prompt);
  if (!review) return "verified result";
  if (flags.BAD_VERDICT) return flags.BAD_VERDICT;
  return flags.REJECT_REVIEW && !prompt.includes("+WRITE fixed by repair")
    ? "NEEDS_CHANGES " + review[1] + " fix the regression"
    : "\n\n---\n\nPASS " + review[1];
});
parentPort!.postMessage(daemon.GETTOMO_PASEO_URL, []);
