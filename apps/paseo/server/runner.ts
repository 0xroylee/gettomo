import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join, delimiter, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { snapshot, type Action } from "../shared/contracts";

export async function runPanel(cwd: string, hostId: string, action: Action) {
  const args = ["panel", "--json", "--host-id", hostId];
  if (action.kind === "ask")
    args.push("--request-id", action.requestId, "--", action.target, action.prompt);
  if (action.kind === "collect") args.push("--collect", String(action.taskId));
  const home = homedir();
  const executable =
    process.env["GETTOMO_BIN"] ||
    process.env["FRIENDS_BIN"] ||
    join(home, ".local", "bin", "gettomo");
  if (!isAbsolute(executable)) throw new Error("Expected absolute CLI path");
  const { stdout } = await promisify(execFile)(executable, args, {
    cwd,
    timeout: 25000,
    maxBuffer: 2_000_000,
    env: {
      ...process.env,
      PATH: join(home, ".bun", "bin") + delimiter + (process.env["PATH"] ?? ""),
    },
  });
  return { ...snapshot.parse(JSON.parse(stdout)), requestId: randomUUID() };
}
