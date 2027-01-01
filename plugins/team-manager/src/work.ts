import GetTomo, { runtime, type TomoRuntimeName } from "@gettomo/sdk";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { basename } from "node:path";
export const retiredRuntime = "orca";
export const retiredHost = retiredRuntime + ":";
export const service = { slack: "slack", discord: "discord" } as const;
export type Receipt = "offline" | "uncertain" | "sent";
export type Network = (typeof service)[keyof typeof service];
export type Setup = {
  layouts?: boolean;
  entry: string;
  cwd: string;
  home: string;
  dataDir: string;
  channels: Network[];
  runtime: TomoRuntimeName;
  paseoUrl: string;
};
export const phase = {
  running: "running",
  blocked: "blocked",
  failed: "failed",
  finished: "finished",
  unknown: "unknown",
  queued: "queued",
} as const;
export type Work = {
  source: TomoRuntimeName;
  host: string;
  id: string;
  cwd: string;
  title: string;
  reply: string;
  updated: string;
  request?: string;
  requestIds?: string[];
  task?: number;
  group?: string;
  phase: (typeof phase)[keyof typeof phase];
};
export type Inventory = { items: Work[]; missing: string[] };
export const dayMs = 86400000;
export const clean = (input: string, length = 100) =>
  input
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
    .replaceAll("@", "＠")
    .trim()
    .slice(0, length);
// Preserve paragraph breaks and code indentation when displaying an agent reply.
export function excerpt(input: string, limit: number) {
  const body = input
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "    ")
    .replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === "\n" ? c : ""))
    .trim()
    .replace(/^---[ \t]*\n+/, "");
  if (body.length <= limit) return body;
  const cut = body.slice(0, limit - 5).replace(/[\uD800-\uDBFF]$/, "");
  return cut + "…" + ((cut.match(/^```/gm)?.length ?? 0) % 2 ? "\n```" : "");
}
export const project = (w: Work) => clean(basename(w.cwd) || w.source, 32);
export const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);
export const key = (w: Work) => digest([w.source, w.host, w.id]);
export const revision = (w: Work) =>
  digest([key(w), w.cwd, w.updated, w.phase, w.title, w.reply, w.request, w.group]);
export const activeRuntime = (s: Setup) => s.runtime ?? runtime.paseo;
export function client(s: Setup, w?: Work) {
  const selected = w?.source ?? activeRuntime(s);
  return new GetTomo({
    cwd: w?.cwd || s.cwd,
    home: s.home,
    command: [process.execPath, "--no-env-file", s.entry],
    runtime: selected,
    hostId: w?.host || undefined,
    ...(selected === runtime.paseo ? { paseoUrl: s.paseoUrl } : {}),
  });
}
export async function json(
  cmd: string,
  args: string[],
  cwd: string,
  timeout = 8000,
): Promise<unknown> {
  const { stdout } = await promisify(execFile)(cmd, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GH_PROMPT_DISABLED: "1" },
    timeout,
    maxBuffer: 12 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}
export function rows(value: unknown, keys: string[] = []): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.filter((item) => item && typeof item === "object");
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (obj["ok"] === false) throw Error("Unavailable");
    for (const k of [...keys, "result", "data"]) {
      if (obj[k] != null)
        return rows(
          obj[k],
          keys.filter((name) => name !== k),
        );
    }
  }
  throw Error("Unknown result");
}
export const field = (item: Record<string, unknown>, ...keys: string[]) => {
  for (const k of keys) {
    const value = item[k];
    if (typeof value === "string" || typeof value === "number") return String(value);
  }
  return "";
};
