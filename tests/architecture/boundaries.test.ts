import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkArchitecture, type ViolationRule } from "../../scripts/architecture.ts";

const repoRoot = join(import.meta.dir, "..", "..");
const fixtures: string[] = [];

afterAll(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

type Files = Record<string, string>;

const manifest = (name: string, dependencies: Record<string, string> = {}, extra = {}) =>
  JSON.stringify({
    name,
    version: "0.0.0",
    private: true,
    type: "module",
    exports: { ".": "./src/index.ts" },
    dependencies,
    ...extra,
  });

/** A minimal valid repository shaped like this one. Each test overrides a few files. */
const validRepo = (): Files => ({
  "package.json": JSON.stringify({ private: true, workspaces: ["apps/*", "packages/*"] }),
  "packages/core/package.json": manifest("@gettomo/core", { effect: "4.2.1" }),
  "packages/core/src/index.ts":
    'import { Effect } from "effect";\nexport const ok = Effect.void;\n',
  "packages/core/src/internal.ts": "export const internal = 1;\n",
  "packages/core/test/core.test.ts": 'import { test } from "bun:test";\ntest("x", () => {});\n',
  "packages/runtimes/package.json": manifest("@gettomo/runtimes", {
    "@gettomo/core": "workspace:*",
  }),
  "packages/runtimes/src/index.ts": 'export { ok } from "@gettomo/core";\n',
  "packages/storage/package.json": manifest("@gettomo/storage", {
    "@gettomo/core": "workspace:*",
  }),
  "packages/storage/src/index.ts":
    'import { readFileSync } from "node:fs";\nexport { readFileSync };\n',
  "apps/cli/package.json": manifest("@gettomo/cli", {
    "@gettomo/core": "workspace:*",
    "@gettomo/runtimes": "workspace:*",
    "@gettomo/storage": "workspace:*",
  }),
  "apps/cli/src/main.ts":
    '#!/usr/bin/env bun\nimport "@gettomo/runtimes";\nimport "@gettomo/storage";\n',
  "apps/paseo/package.json": manifest(
    "@gettomo/paseo",
    {},
    {
      exports: { ".": "./shared/contracts.ts" },
      devDependencies: {
        "@getpaseo/plugin": "0.21.5",
        react: "19.1.0",
        "react-native": "0.81.5",
        zod: "4.4.3",
      },
    },
  ),
  "apps/paseo/shared/contracts.ts":
    'import { defineRpc } from "@getpaseo/plugin";\nimport { z } from "zod";\nexport const schema = z.object({ ok: z.boolean() });\nexport { defineRpc };\n',
  "apps/paseo/client/panel.tsx":
    'import { useRpc } from "@getpaseo/plugin/client";\nimport { useState } from "react";\nimport { Text, View } from "react-native";\nimport { schema } from "../shared/contracts.ts";\nexport function Panel() { const [n] = useState(0); return <View><Text>{String(n)}{String(Boolean(useRpc && schema))}</Text></View>; }\n',
  "apps/paseo/index.client.tsx":
    'import type { PluginClientContext } from "@getpaseo/plugin/client";\nimport { Panel } from "./client/panel.tsx";\nexport default function contribute(_c: PluginClientContext) { return Panel; }\n',
  "apps/paseo/server/runner.ts":
    'import { randomUUID } from "node:crypto";\nimport { schema } from "../shared/contracts.ts";\nexport const run = () => ({ id: randomUUID(), schema });\n',
  "apps/paseo/index.server.ts":
    'import type { PluginServerContext } from "@getpaseo/plugin/server";\nimport { run } from "./server/runner.ts";\nexport default function contribute(_s: PluginServerContext) { return run; }\n',
});

const check = (overrides: Files, remove: string[] = []) => {
  const root = mkdtempSync(join(tmpdir(), "uaf-arch-"));
  fixtures.push(root);
  const files = { ...validRepo(), ...overrides };
  for (const path of remove) delete files[path];
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return checkArchitecture(root);
};

const rules = (violations: ReturnType<typeof check>): ViolationRule[] =>
  violations.map((violation) => violation.rule);

describe("architecture boundaries", () => {
  test("this repository satisfies every boundary rule", () => {
    expect(checkArchitecture(repoRoot)).toEqual([]);
  });

  test("the valid fixture passes, so each negative case isolates one rule", () => {
    expect(check({})).toEqual([]);
  });

  test("rejects an adapter that declares and imports another adapter", () => {
    const violations = check({
      "packages/runtimes/package.json": manifest("@gettomo/runtimes", {
        "@gettomo/core": "workspace:*",
        "@gettomo/storage": "workspace:*",
      }),
      "packages/runtimes/src/index.ts": 'export * from "@gettomo/storage";\n',
    });
    expect(rules(violations)).toEqual(["forbidden-dependency"]);
    expect(violations[0]?.message).toContain("must not depend on adapter @gettomo/storage");
  });

  test("rejects core depending on an adapter or app", () => {
    const violations = check({
      "packages/core/package.json": manifest("@gettomo/core", {
        effect: "4.2.1",
        "@gettomo/runtimes": "workspace:*",
      }),
    });
    expect(rules(violations)).toContain("forbidden-dependency");
  });

  test("rejects an import of a package that is not declared", () => {
    const violations = check({
      "packages/runtimes/src/index.ts": 'import { z } from "zod";\nexport const schema = z;\n',
    });
    expect(rules(violations)).toEqual(["undeclared-dependency"]);
    expect(violations[0]?.file).toBe("packages/runtimes/src/index.ts");
  });

  test("rejects an undeclared workspace import even when the layer would allow it", () => {
    const violations = check({
      "apps/cli/src/main.ts":
        'import "@gettomo/runtimes";\nimport "@gettomo/storage";\nimport "@gettomo/channels";\n',
    });
    expect(rules(violations)).toEqual(["undeclared-dependency"]);
  });

  test("rejects type-only imports of undeclared packages", () => {
    const violations = check({
      "packages/runtimes/src/index.ts":
        'import type { Hono } from "hono";\nexport type App = Hono;\nexport type T = import("express").Express;\n',
    });
    expect(violations.map((violation) => violation.message).toSorted()).toEqual([
      "express is not declared in package.json",
      "hono is not declared in package.json",
    ]);
  });

  test("rejects deep imports into another workspace", () => {
    const violations = check({
      "packages/runtimes/src/index.ts":
        'export { internal } from "@gettomo/core/src/internal.ts";\n',
    });
    expect(rules(violations)).toEqual(["deep-import"]);
  });

  test("rejects relative imports that reach into another workspace", () => {
    const violations = check({
      "packages/runtimes/src/index.ts": 'export { internal } from "../../core/src/internal.ts";\n',
    });
    expect(rules(violations)).toEqual(["relative-escape"]);
  });

  test("rejects platform imports in core source", () => {
    const violations = check({
      "packages/core/src/index.ts":
        'import { readFileSync } from "node:fs";\nimport { Database } from "bun:sqlite";\nexport { readFileSync, Database };\n',
    });
    expect(rules(violations)).toEqual(["platform-import", "platform-import"]);
  });

  test("rejects platform dependencies declared by core", () => {
    const violations = check({
      "packages/core/package.json": manifest("@gettomo/core", {
        effect: "4.2.1",
        "@types/node": "26.0.0",
      }),
    });
    expect(rules(violations)).toEqual(["core-dependency"]);
  });

  test("rejects dependency cycles", () => {
    const violations = check({
      "packages/core/package.json": manifest("@gettomo/core", {
        effect: "4.2.1",
        "@gettomo/runtimes": "workspace:*",
      }),
    });
    const cycle = violations.find((violation) => violation.rule === "cycle");
    expect(cycle?.message).toBe(
      "dependency cycle: @gettomo/core -> @gettomo/runtimes -> @gettomo/core",
    );
  });

  test("rejects workspaces without a public export or private flag", () => {
    const violations = check({
      "packages/storage/package.json": JSON.stringify({
        name: "@gettomo/storage",
        dependencies: { "@gettomo/core": "workspace:*" },
      }),
    });
    expect(rules(violations)).toEqual(["workspace-manifest", "workspace-manifest"]);
  });

  test("rejects inline type re-exports and type imports in declaration files", () => {
    const violations = check({
      "packages/runtimes/src/index.ts":
        'export { ok } from "@gettomo/core";\nexport { type descriptor } from "@gettomo/storage";\n',
      "packages/runtimes/src/types.d.ts":
        'import type { descriptor } from "@gettomo/channels";\nexport type D = typeof descriptor;\n',
    });
    expect(violations.map((violation) => [violation.rule, violation.file])).toEqual([
      ["undeclared-dependency", "packages/runtimes/src/index.ts"],
      ["undeclared-dependency", "packages/runtimes/src/types.d.ts"],
    ]);
  });

  test("rejects triple-slash type references and module augmentation of undeclared packages", () => {
    const violations = check({
      "packages/runtimes/src/ambient.d.ts":
        '/// <reference types="@gettomo/storage" />\ndeclare module "@gettomo/channels" {\n  export const extra: number;\n}\ndeclare module "*.svg";\n',
    });
    expect(violations.map((violation) => violation.message)).toEqual([
      "@gettomo/channels is not declared in package.json",
      "@gettomo/storage is not declared in package.json",
    ]);
  });

  test("rejects multi-line type imports of an undeclared adapter", () => {
    const violations = check({
      "packages/runtimes/src/index.ts":
        'import {\n  type descriptor,\n} from "@gettomo/storage";\nexport type D = typeof descriptor;\n',
    });
    expect(rules(violations)).toEqual(["undeclared-dependency"]);
  });

  test("rejects named export subpaths and imports through them", () => {
    const violations = check({
      "packages/core/package.json": manifest(
        "@gettomo/core",
        { effect: "4.2.1" },
        { exports: { ".": "./src/index.ts", "./internal": "./src/internal.ts" } },
      ),
      "packages/runtimes/src/index.ts": 'export { internal } from "@gettomo/core/internal";\n',
    });
    expect(rules(violations)).toEqual(["workspace-manifest", "deep-import"]);
  });

  test("rejects non-literal dynamic loads that could hide a platform module in core", () => {
    const violations = check({
      "packages/core/src/index.ts":
        'const driver = "bun:sqlite";\nexport const load = (): Promise<unknown> => import(driver);\nexport const req = () => require(`node:${"fs"}`);\n',
    });
    expect(violations.map((violation) => violation.rule)).toEqual(["non-literal-import"]);
  });

  test("rejects literal require() of a platform module in core", () => {
    const violations = check({
      "packages/core/src/index.ts": 'export const fs = require("node:fs");\n',
    });
    expect(rules(violations)).toEqual(["platform-import"]);
  });

  test("comments cannot hide an import from the checker", () => {
    const violations = check({
      "packages/runtimes/src/types.d.ts":
        'import type { descriptor } from /* adapter contract */ "@gettomo/storage";\nexport type D = typeof descriptor;\n',
      "packages/runtimes/src/index.ts":
        'export { ok } from "@gettomo/core";\nexport const load = () => import /* lazy */ (\n  // the module\n  "zod"\n);\n',
    });
    expect(violations.map((violation) => violation.message)).toEqual([
      "zod is not declared in package.json",
      "@gettomo/storage is not declared in package.json",
    ]);
  });

  test("a commented non-literal load in core is still rejected", () => {
    const violations = check({
      "packages/core/src/index.ts":
        'const driver = "bun:sqlite";\nexport const load = (): Promise<unknown> => import /* hidden */ (driver);\n',
    });
    expect(rules(violations)).toEqual(["non-literal-import"]);
  });

  test("imports mentioned only in comments or strings are not imports", () => {
    const violations = check({
      "packages/runtimes/src/index.ts": [
        'export { ok } from "@gettomo/core";',
        '// import { z } from "zod";',
        '/* const x = require(name); import("express") */',
        'export const message = "The examples show import(driver) and require(\\"zod\\") for comparison.";',
        'export const doc = `declare module "hono" {}`;',
        "",
      ].join("\n"),
    });
    expect(violations).toEqual([]);
  });

  test("a file that does not parse is reported instead of skipped", () => {
    const violations = check({
      "packages/runtimes/src/broken.ts": 'import { from "@gettomo/storage";\n',
    });
    expect(rules(violations)).toContain("parse-error");
  });

  test("triple-slash references are read in any attribute order", () => {
    const violations = check({
      "packages/runtimes/src/review-type.ts":
        '/// <reference preserve="true" path="../../storage/src/contract.d.ts" />\nexport type C = StorageContract;\n',
      "packages/storage/src/contract.d.ts": "declare interface StorageContract {}\n",
    });
    expect(violations.map((violation) => [violation.rule, violation.file])).toEqual([
      ["relative-escape", "packages/runtimes/src/review-type.ts"],
    ]);
  });

  test("module.require, import.meta.require and require.resolve are loads", () => {
    const violations = check({
      "packages/runtimes/src/load.cts":
        'module.exports = () => module.require("@gettomo/storage");\n',
      "packages/runtimes/src/meta.ts":
        'export const a = import.meta.require("zod");\nexport const b = require.resolve("hono");\n',
    });
    expect(violations.map((violation) => violation.message).toSorted()).toEqual([
      "@gettomo/storage is not declared in package.json",
      "hono is not declared in package.json",
      "zod is not declared in package.json",
    ]);
  });

  test("aliasing require or using createRequire is rejected", () => {
    const violations = check({
      "packages/runtimes/src/alias.ts":
        'import { createRequire } from "node:module";\nconst load = require;\nexport const a = load("zod");\nexport const b = createRequire(import.meta.url)("hono");\n',
      "packages/runtimes/src/ok.ts": "export const options = { require: true };\n",
    });
    expect(violations.map((violation) => [violation.rule, violation.file])).toEqual([
      ["non-literal-import", "packages/runtimes/src/alias.ts"],
    ]);
  });

  test("core may not reference a platform lib such as dom", () => {
    const violations = check({
      "packages/core/src/index.ts":
        '/// <reference lib="dom" />\n/// <reference lib="es2024" />\nexport const title = (): string => document.title;\n',
    });
    expect(violations.map((violation) => violation.message)).toEqual([
      "core must stay runtime-neutral; found lib reference dom",
    ]);
  });

  test("accepts literal dynamic imports of declared packages", () => {
    const violations = check({
      "packages/runtimes/src/index.ts": 'export const load = () => import("@gettomo/core");\n',
    });
    expect(violations).toEqual([]);
  });

  test("paseo client rejects side-effect node:fs import", () => {
    const violations = check({
      "apps/paseo/client/panel.tsx": 'import "node:fs";\nexport const Panel = () => null;\n',
    });
    expect(rules(violations)).toEqual(["paseo-boundary"]);
  });

  test("paseo index.client rejects dynamic import of node:path", () => {
    const violations = check({
      "apps/paseo/index.client.tsx": 'export const load = () => import("node:path");\n',
    });
    expect(rules(violations)).toEqual(["paseo-boundary"]);
  });

  test("paseo nested client file rejects importing server module", () => {
    const violations = check({
      "apps/paseo/client/sub/view.tsx":
        'import { run } from "../../server/runner.ts";\nexport const ViewItem = () => run;\n',
    });
    expect(rules(violations)).toEqual(["paseo-boundary"]);
  });

  test("paseo client rejects HTML JSX elements", () => {
    const violations = check({
      "apps/paseo/client/panel.tsx": "export const Panel = () => <div>hello</div>;\n",
    });
    expect(rules(violations)).toEqual(["paseo-boundary"]);
  });

  test("paseo client rejects DOM globals without false positives on property keys", () => {
    const violations = check({
      "apps/paseo/client/panel.tsx": "export const href = () => window.location.href;\n",
      "apps/paseo/client/safe.ts":
        "export const safe = (obj: { window: number }) => ({ window: obj.window });\nexport const destructure = (state: { localStorage: string }, navigator: string) => { const { localStorage: store } = state; return store; };\nexport type NavigatorProp = { navigator: string };\n",
      "apps/paseo/client/web.ts": "export const webHref = () => window.location.href;\n",
    });
    expect(violations.map((violation) => [violation.rule, violation.file])).toEqual([
      ["paseo-boundary", "apps/paseo/client/panel.tsx"],
    ]);
  });

  test("paseo server rejects client relative imports", () => {
    const violations = check({
      "apps/paseo/server/runner.ts":
        'import { Panel } from "../client/panel.tsx";\nexport const run = () => Panel;\n',
    });
    expect(rules(violations)).toEqual(["paseo-boundary"]);
  });

  test("paseo server rejects react-native and client SDK imports", () => {
    const violations = check({
      "apps/paseo/server/runner.ts":
        'import { View } from "react-native";\nexport const run = () => View;\n',
    });
    expect(rules(violations)).toEqual(["paseo-boundary"]);
  });

  test("paseo client rejects @getpaseo/plugin/server and internal host imports", () => {
    const violations = check({
      "apps/paseo/client/panel.tsx":
        'import type { PluginServerContext } from "@getpaseo/plugin/server";\nexport type Ctx = PluginServerContext;\n',
      "apps/paseo/index.client.tsx":
        'import "@getpaseo/plugin/client/host";\nexport default () => () => {};\n',
    });
    expect(violations.map((violation) => [violation.rule, violation.file])).toEqual([
      ["paseo-boundary", "apps/paseo/client/panel.tsx"],
      ["paseo-boundary", "apps/paseo/index.client.tsx"],
    ]);
  });

  test("paseo shared rejects platform imports", () => {
    const violations = check({
      "apps/paseo/shared/contracts.ts":
        'import { randomUUID } from "node:crypto";\nexport const id = randomUUID;\n',
    });
    expect(rules(violations)).toEqual(["paseo-boundary"]);
  });
});
