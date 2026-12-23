import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  connectPaseoCleanupClient,
  type LiveEnv,
  sweepLiveLeftovers,
  validatePaseoUrl,
} from "./paseo-live-support.ts";

class SweepUsageError extends Error {}

export async function paseoLiveSweep(
  env: LiveEnv,
  { connect = connectPaseoCleanupClient, now = () => new Date() } = {},
) {
  const url = env["GETTOMO_LIVE_PASEO_URL"];
  if (!url) throw new SweepUsageError("GETTOMO_LIVE_PASEO_URL is required for the Paseo sweep.");
  try {
    validatePaseoUrl(url);
  } catch {
    throw new SweepUsageError(
      "GETTOMO_LIVE_PASEO_URL must be a valid ws:// or wss:// URL without credentials or fragments.",
    );
  }
  const mode = env["GETTOMO_LIVE_SWEEP"] === undefined ? "list" : env["GETTOMO_LIVE_SWEEP"];
  if (mode !== "list" && mode !== "delete") {
    throw new SweepUsageError("GETTOMO_LIVE_SWEEP must be list or delete.");
  }
  const tmpRoot = realpathSync(tmpdir());
  const clock = now();
  const client = await connect(url);
  try {
    return await sweepLiveLeftovers(client, { mode, now: clock, tmpRoot });
  } finally {
    await client.close();
  }
}

export async function runPaseoLiveSweep(
  env: LiveEnv,
  deps?: Parameters<typeof paseoLiveSweep>[1],
  output: Pick<Console, "log" | "error"> = console,
): Promise<number> {
  try {
    const result = await paseoLiveSweep(env, deps);
    output.log(JSON.stringify(result, null, 2));
    return result.warnings.length ? 1 : 0;
  } catch (error) {
    output.error(error instanceof SweepUsageError ? error.message : "Paseo sweep failed.");
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await runPaseoLiveSweep(process.env);
}
