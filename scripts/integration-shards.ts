import { readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";

export const INTEGRATION_SHARD_COUNT = 4;

// Measured local baselines in seconds used for deterministic LPT balancing.
const ESTIMATED_SECONDS: Readonly<Record<string, number>> = {
  "slack.test.ts": 177,
  "cli-e2e.test.ts": 159,
  "terminal-runtimes.test.ts": 129,
  "bots.test.ts": 96,
};
const DEFAULT_WEIGHT = 10;
const weight = (file: string) => ESTIMATED_SECONDS[basename(file)] ?? DEFAULT_WEIGHT;

function parsePositiveInt(raw: string | undefined, flag: string): number {
  if (!raw || !/^[1-9]\d*$/.test(raw))
    throw new Error(`${flag} must be a positive integer, got ${JSON.stringify(raw)}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) throw new Error(`${flag} exceeds safe integer range`);
  return value;
}

export function listIntegrationTests(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
    .map((entry) => join(dir, entry.name))
    .toSorted((a, b) => basename(a).localeCompare(basename(b)));
}

export function partitionIntegrationTests(files: readonly string[], total: number): string[][] {
  if (!Number.isSafeInteger(total) || total < 1)
    throw new Error(`Shard total must be a positive integer, got ${total}`);
  const unique = [...new Set(files)];
  if (unique.length !== files.length)
    throw new Error("Duplicate test file paths passed to partitionIntegrationTests");

  const ordered = [...files].toSorted(
    (a, b) => weight(b) - weight(a) || basename(a).localeCompare(basename(b)) || a.localeCompare(b),
  );
  const shards = Array.from({ length: total }, () => [] as string[]);
  const loads = Array.from({ length: total }, () => 0);

  for (const file of ordered) {
    let lightest = 0;
    for (let index = 1; index < total; index++) {
      if ((loads[index] ?? 0) < (loads[lightest] ?? 0)) lightest = index;
    }
    shards[lightest]?.push(file);
    loads[lightest] = (loads[lightest] ?? 0) + weight(file);
  }
  return shards;
}

export function selectIntegrationShard(
  files: readonly string[],
  shard: number,
  total: number,
): string[] {
  const buckets = partitionIntegrationTests(files, total);
  if (!Number.isSafeInteger(shard) || shard < 1 || shard > total)
    throw new Error(`Shard index ${shard} must be between 1 and ${total}`);
  return buckets[shard - 1] ?? [];
}

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({
      options: {
        shard: { type: "string" },
        total: { type: "string" },
        dir: { type: "string" },
        list: { type: "boolean" },
      },
      allowPositionals: true,
    });
    if (positionals.length > 0)
      throw new Error(`Unexpected positional arguments: ${positionals.join(" ")}`);
    const root = join(import.meta.dir, "..");
    const dir = values.dir ?? join(root, "tests", "integration");
    const total = parsePositiveInt(values.total ?? String(INTEGRATION_SHARD_COUNT), "--total");
    const shard = parsePositiveInt(values.shard, "--shard");
    const files = listIntegrationTests(dir);
    if (files.length === 0) throw new Error(`No *.test.ts files found in ${dir}`);
    const selected = selectIntegrationShard(files, shard, total);
    if (values.list) {
      for (const file of selected) console.log(file);
      process.exit(0);
    }
    if (selected.length === 0) {
      console.log(`Integration shard ${shard}/${total}: no files assigned`);
      process.exit(0);
    }
    console.log(
      `Integration shard ${shard}/${total}: ${selected.map((file) => basename(file)).join(", ")}`,
    );
    const result = Bun.spawnSync([process.execPath, "test", "--timeout", "30000", ...selected], {
      cwd: root,
      stdio: ["inherit", "inherit", "inherit"],
    });
    process.exit(result.exitCode ?? 1);
  } catch (error) {
    console.error(`integration-shards: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
