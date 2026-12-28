import { readdirSync } from "node:fs";
import { join } from "node:path";

const minimum = 90;
const prefix = "packages/sdk/src/";

// Bun's text summary averages file percentages. Count executable lines once across the SDK.
export function checkSdkCoverage(lcov: string, sources: readonly string[]): string {
  const missing = new Set(sources.map((file) => prefix + file));
  let total = 0;
  let covered = 0;
  for (const record of lcov.replaceAll("\r\n", "\n").split("end_of_record\n")) {
    const file = /^SF:(.+)$/m.exec(record)?.[1]?.replaceAll("\\", "/");
    if (!file?.startsWith(prefix)) continue;
    if (!missing.delete(file)) throw new Error(`Unexpected or duplicate SDK coverage for ${file}`);
    const lines = Number(/^LF:(\d+)$/m.exec(record)?.[1]);
    const hits = Number(/^LH:(\d+)$/m.exec(record)?.[1]);
    if (!Number.isSafeInteger(lines) || !Number.isSafeInteger(hits) || hits > lines)
      throw new Error(`Invalid SDK line counts for ${file}`);
    total += lines;
    covered += hits;
  }
  if (missing.size || total === 0)
    throw new Error(`Missing SDK coverage for ${[...missing].join(", ") || "executable lines"}`);
  if (covered * 100 < minimum * total)
    throw new Error(`SDK line coverage below ${minimum}% (${covered}/${total} lines)`);
  return `SDK line coverage ${((covered * 100) / total).toFixed(2)}% (${covered}/${total} lines, minimum ${minimum}%)`;
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..");
  // types.ts contains declarations only and has no executable lines.
  const sources = readdirSync(join(root, prefix), { recursive: true, encoding: "utf8" }).filter(
    (file) => file.endsWith(".ts") && !file.endsWith(".d.ts") && file !== "types.ts",
  );
  const lcov = await Bun.file(join(root, "coverage/sdk/lcov.info")).text();
  console.log(checkSdkCoverage(lcov, sources));
}
