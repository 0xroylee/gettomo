import { spawnSync } from "node:child_process";
import { bin } from "./cli-sandbox.ts";

export const initialize = {
  method: "initialize",
  params: {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "integration", version: "1" },
  },
};
export const initialized = { method: "notifications/initialized", id: undefined };
export const call = (name: string, args: Record<string, unknown> = {}) => ({
  method: "tools/call",
  params: { name, arguments: args },
});

export function mcp(
  cwd: string,
  env: Record<string, string>,
  messages: object[],
  flags: string[] = [],
) {
  const input = messages
    .map((message, id) => JSON.stringify({ jsonrpc: "2.0", id, ...message }))
    .join("\n");
  const result = spawnSync(bin, ["mcp", ...flags], {
    cwd,
    env,
    input: input + "\n",
    encoding: "utf8",
    timeout: 20000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0 || result.stderr) throw new Error(result.stderr);
  return result.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}
