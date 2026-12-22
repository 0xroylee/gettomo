import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { action as actionSchema, snapshot, type Action } from "../shared/contracts";

function buildArgs(hostId: string, parsed: Action): string[] {
  const args = ["panel", "--json", "--host-id", hostId];
  switch (parsed.kind) {
    case "list":
      return args;
    case "ask":
      args.push("--request-id", parsed.requestId, "--", parsed.target, parsed.prompt);
      return args;
    case "collect":
      args.push("--collect", String(parsed.taskId));
      return args;
    case "thread":
      args.push("--thread", String(parsed.taskId));
      return args;
    case "agents":
      args.push("--agents");
      return args;
    case "create-friend":
      args.push("--create-friend", parsed.name, "--model", parsed.model);
      if (parsed.preset) args.push("--preset", parsed.preset);
      args.push("--", parsed.description, parsed.role);
      return args;
    case "update-friend":
      args.push(
        "--update-friend",
        parsed.name,
        "--model",
        parsed.model,
        "--",
        parsed.description,
        parsed.role,
      );
      return args;
    case "create-group":
      args.push(
        "--create-group",
        parsed.name,
        "--lead",
        parsed.lead,
        "--",
        parsed.members.join(","),
      );
      return args;
  }
}

export async function runPanel(cwd: string, hostId: string, input: Action) {
  const parsed = actionSchema.parse(input);
  const args = buildArgs(hostId, parsed);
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
