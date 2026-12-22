import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PASEO_DIR = join(import.meta.dir, "..");
const OVERVIEW_PATH = join(PASEO_DIR, "OVERVIEW.md");
const MANIFEST_PATH = join(PASEO_DIR, "paseo-plugin.json");

export function validateOverviewText(overview: string): string[] {
  const errors: string[] = [];
  if (overview.includes("—")) {
    errors.push("must not contain em dashes (—)");
  }
  if (/\bnpm\s+install\b/i.test(overview)) {
    errors.push("must not contain `npm install`");
  }
  if (/\bnpm\s+i\b/i.test(overview)) {
    errors.push("must not contain `npm i`");
  }
  if (/\bpaseo\s+plugin\s+add\b/i.test(overview)) {
    errors.push("must not contain `paseo plugin add`");
  }
  return errors;
}

export function validatePluginManifest(raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return ["paseo-plugin.json must be valid JSON"];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return ["paseo-plugin.json must be a JSON object"];
  }

  const record = parsed as Record<string, unknown>;
  const errors: string[] = [];
  if (typeof record["id"] !== "string" || !record["id"].trim()) {
    errors.push("manifest id must be a non-empty string");
  }
  if (typeof record["name"] !== "string" || !record["name"].trim()) {
    errors.push("manifest name must be a non-empty string");
  }

  const requirements = record["requirements"];
  const paseoReq =
    requirements && typeof requirements === "object" && !Array.isArray(requirements)
      ? (requirements as Record<string, unknown>)["paseo"]
      : undefined;
  if (typeof paseoReq !== "string" || !paseoReq.trim()) {
    errors.push("manifest requirements.paseo must be a non-empty string");
  }
  return errors;
}

// Client/server/shared AST module, JSX, and DOM boundaries are enforced
// canonically by `scripts/architecture.ts` (`paseo-boundary`).
describe("paseo plugin doc and manifest hygiene", () => {
  test("OVERVIEW.md passes validateOverviewText", () => {
    const overview = readFileSync(OVERVIEW_PATH, "utf8");
    expect(validateOverviewText(overview)).toEqual([]);
  });

  test("validateOverviewText rejects em dashes and forbidden install commands", () => {
    expect(validateOverviewText("Clean — dash")).toEqual(["must not contain em dashes (—)"]);
    expect(validateOverviewText("Run npm install foo")).toEqual(["must not contain `npm install`"]);
    expect(validateOverviewText("Run npm i foo")).toEqual(["must not contain `npm i`"]);
    expect(validateOverviewText("Run paseo plugin add foo")).toEqual([
      "must not contain `paseo plugin add`",
    ]);
  });

  test("paseo-plugin.json is a valid Paseo plugin manifest", () => {
    const raw = readFileSync(MANIFEST_PATH, "utf8");
    expect(validatePluginManifest(raw)).toEqual([]);
  });

  test("validatePluginManifest rejects malformed JSON or missing required fields", () => {
    expect(validatePluginManifest("{")).toEqual(["paseo-plugin.json must be valid JSON"]);
    expect(validatePluginManifest("{}")).toEqual([
      "manifest id must be a non-empty string",
      "manifest name must be a non-empty string",
      "manifest requirements.paseo must be a non-empty string",
    ]);
  });
});
