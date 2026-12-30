import { readFileSync } from "node:fs";
import { join } from "node:path";

export const bundledSkillNames = ["investigation", "diff-review", "verification"] as const;

// Bun runs this macro at build time, including for the single-file release bundle.
export function skillDocuments() {
  return bundledSkillNames.map((name) => ({
    name,
    source: readFileSync(join(import.meta.dir, "../../../skills", name, "SKILL.md"), "utf8"),
  }));
}
