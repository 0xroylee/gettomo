import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { field, json, rows, type Setup } from "./work.ts";

export const localOrca = ["--environment", "local", "--json"];
export const orcaStatus = {
  ready: "ready",
  offline: "offline",
  unavailable: "unavailable",
} as const;
type Status = {
  result?: { app?: { running?: boolean }; runtime?: { state?: string; reachable?: boolean } };
};
export async function prepareOrca(s: Setup, bin: string, morning: boolean) {
  const status = async () => (await json(bin, ["status", ...localOrca], s.cwd)) as Status;
  try {
    let state = (await status()).result;
    if (state?.app?.running === false && state.runtime?.state === "not_running") {
      const config = join(s.dataDir, "orca.json");
      if (
        !morning ||
        !existsSync(config) ||
        JSON.parse(readFileSync(config, "utf8")).openForMorning !== true
      )
        return orcaStatus.offline;
      await json(bin, ["open", ...localOrca], s.cwd, 30000);
      state = (await status()).result;
    }
    // Opening the app can finish before its workspace graph is ready.
    const attempts = morning ? 12 : 0;
    for (let retry = 0; state?.runtime?.state === "graph_not_ready" && retry < attempts; retry++) {
      await Bun.sleep(500);
      state = (await status()).result;
    }
    if (state?.runtime?.state === "graph_not_ready" || state?.runtime?.reachable === false)
      return orcaStatus.unavailable;
    return orcaStatus.ready;
  } catch {
    return orcaStatus.unavailable;
  }
}

// An explicit run makes task-list read-only and independent of the caller's terminal.
export async function orcaTasks(
  s: Setup,
  bin: string,
  collect: (args: string[], run: string) => Promise<void>,
) {
  const visited = new Set<string>();
  const seen = new Set<string>();
  let cursor = "";
  do {
    const page = (await json(
      bin,
      [
        "orchestration",
        "run-list",
        "--full",
        ...(cursor ? ["--cursor", cursor] : []),
        ...localOrca,
      ],
      s.cwd,
    )) as { result?: Record<string, unknown> };
    const result = page.result ?? {};
    for (const run of rows(page, ["runs"])) {
      const id = field(run, "id", "runId", "run_id");
      if (!id) throw Error("Missing Orca run");
      if (seen.has(id)) continue;
      seen.add(id);
      await collect(["orchestration", "task-list", "--run", id, "--full"], id);
    }
    cursor = field(result, "nextCursor", "next_cursor");
    if (cursor && visited.has(cursor)) throw Error("Repeated Orca cursor");
    if (cursor) visited.add(cursor);
  } while (cursor);
}
