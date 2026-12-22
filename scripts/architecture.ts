/**
 * Workspace boundary checker.
 *
 * Reads every workspace manifest and source file and reports violations of the
 * dependency rules in docs/architecture.md. Source files are parsed with oxc-parser,
 * so comments and strings cannot hide or fake an import. Tests run it against
 * throwaway fixture repositories.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parseSync } from "oxc-parser";

export const SCOPE = "@gettomo/";

export type Layer = "core" | "adapter" | "app";

export type ViolationRule =
  | "workspace-manifest"
  | "core-dependency"
  | "forbidden-dependency"
  | "cycle"
  | "undeclared-dependency"
  | "deep-import"
  | "relative-escape"
  | "non-literal-import"
  | "parse-error"
  | "platform-import"
  | "paseo-boundary";

export interface Violation {
  readonly rule: ViolationRule;
  readonly workspace: string;
  readonly file?: string;
  readonly message: string;
}

export interface Workspace {
  readonly name: string;
  readonly dir: string;
  readonly layer: Layer;
  readonly manifest: Manifest;
}

interface Manifest {
  readonly name?: unknown;
  readonly private?: unknown;
  readonly exports?: unknown;
  readonly workspaces?: unknown;
  readonly dependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
  readonly optionalDependencies?: Record<string, string>;
}

/** External packages core may depend on. Anything else would tie core to a platform. */
export const CORE_EXTERNAL_ALLOWLIST: ReadonlySet<string> = new Set(["effect"]);

/** Workspace layers each layer may depend on. Adapters never depend on each other. */
const ALLOWED_LAYERS: Record<Layer, ReadonlySet<Layer>> = {
  core: new Set(),
  adapter: new Set(["core"]),
  app: new Set(["core", "adapter"]),
};

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".jsx"];
const SKIPPED_DIRS = new Set(["node_modules", "dist", "coverage", ".turbo"]);
const BUILTINS = new Set(builtinModules);

const readJson = (path: string): Manifest => JSON.parse(readFileSync(path, "utf8")) as Manifest;

const layerOf = (root: string, dir: string, name: string): Layer => {
  const rel = relative(root, dir).split(sep);
  if (rel[0] === "apps") return "app";
  return name === `${SCOPE}core` ? "core" : "adapter";
};

/** Expands the root `workspaces` globs. Only the `<dir>/*` form is supported. */
export const discoverWorkspaces = (root: string): Workspace[] => {
  const rootManifest = readJson(join(root, "package.json"));
  const patterns = Array.isArray(rootManifest.workspaces) ? rootManifest.workspaces : [];
  const workspaces: Workspace[] = [];
  for (const pattern of patterns) {
    if (typeof pattern !== "string" || !pattern.endsWith("/*")) {
      throw new Error(`Unsupported workspace pattern: ${String(pattern)}`);
    }
    const parent = join(root, pattern.slice(0, -2));
    if (!existsSync(parent)) continue;
    for (const entry of readdirSync(parent).toSorted()) {
      const dir = join(parent, entry);
      const manifestPath = join(dir, "package.json");
      if (!statSync(dir).isDirectory() || !existsSync(manifestPath)) continue;
      const manifest = readJson(manifestPath);
      const name = typeof manifest.name === "string" ? manifest.name : relative(root, dir);
      workspaces.push({ name, dir, layer: layerOf(root, dir, name), manifest });
    }
  }
  return workspaces;
};

const declaredDependencies = (manifest: Manifest): Set<string> =>
  new Set([
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.devDependencies ?? {}),
    ...Object.keys(manifest.peerDependencies ?? {}),
    ...Object.keys(manifest.optionalDependencies ?? {}),
  ]);

/** Subpaths a manifest exports. A string or a conditions object exports only ".". */
const exportedSubpaths = (manifest: Manifest): string[] => {
  const exportsField = manifest.exports;
  if (typeof exportsField === "string") return ["."];
  if (exportsField && typeof exportsField === "object") {
    const keys = Object.keys(exportsField);
    return keys.some((key) => key.startsWith(".")) ? keys.toSorted() : ["."];
  }
  return [];
};

const listSourceFiles = (dir: string): string[] => {
  const files: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) walk(join(current, entry.name));
      } else if (SOURCE_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) {
        files.push(join(current, entry.name));
      }
    }
  };
  walk(dir);
  return files.toSorted();
};

export interface ModuleScan {
  /** Every module specifier the file loads, including type-only and ambient forms. */
  readonly specifiers: string[];
  /**
   * Loads the checker cannot resolve: `import(...)` or `require(...)` with an argument
   * that is not a single string, and any other use of `require` or `createRequire`.
   */
  readonly nonLiteralLoads: number;
  /** `/// <reference lib="..." />` directives, which add ambient globals. */
  readonly libReferences: string[];
  /** Lowercase JSX opening element tag names (HTML tags such as `div`, `span`, `svg`). */
  readonly htmlJsxElements: string[];
  /** Unqualified references to browser DOM globals (`window`, `document`, `localStorage`, `navigator`). */
  readonly domGlobals: string[];
  /** Parser diagnostics. A file that does not parse cannot be checked. */
  readonly errors: string[];
}

type AstNode = { readonly type: string } & Record<string, unknown>;

const isNode = (value: unknown): value is AstNode =>
  typeof value === "object" && value !== null && typeof (value as AstNode).type === "string";

/** The value of a string literal or an expression-free template literal, if the node is one. */
const literalString = (node: unknown): string | undefined => {
  if (!isNode(node)) return undefined;
  if (node.type === "Literal" && typeof node["value"] === "string") return node["value"];
  if (node.type === "TemplateLiteral") {
    const expressions = node["expressions"];
    const quasis = node["quasis"];
    if (Array.isArray(expressions) && expressions.length === 0 && Array.isArray(quasis)) {
      const cooked = (quasis[0] as { value?: { cooked?: unknown } } | undefined)?.value?.cooked;
      if (typeof cooked === "string") return cooked;
    }
  }
  return undefined;
};

const TRIPLE_SLASH = /^\/\s*<reference\b/;
const ATTRIBUTE = /([\w-]+)\s*=\s*["']([^"']*)["']/g;
/** Identifiers that load modules by value. Outside a literal call they defeat the checker. */
const LOADER_NAMES = new Set(["require", "createRequire"]);
const KEY_PARENTS = new Set([
  "Property",
  "MethodDefinition",
  "PropertyDefinition",
  "AccessorProperty",
  "TSPropertySignature",
  "TSMethodSignature",
]);
const DOM_GLOBALS = new Set(["window", "document", "localStorage", "navigator"]);
const DECL_ID_PARENTS = new Set([
  "VariableDeclarator",
  "FunctionDeclaration",
  "FunctionExpression",
  "ClassDeclaration",
  "ClassExpression",
  "TSInterfaceDeclaration",
  "TSTypeAliasDeclaration",
  "TSEnumDeclaration",
  "TSEnumMember",
  "TSModuleDeclaration",
]);

const isNonGlobalIdentifier = (parent: AstNode | undefined, key: string | undefined): boolean => {
  if (!parent) return false;
  if (parent.type === "MemberExpression" && key === "property" && !parent["computed"]) {
    return true;
  }
  if (parent.type === "TSQualifiedName" && key === "right") return true;
  if (
    parent.type === "ImportSpecifier" ||
    parent.type === "ImportDefaultSpecifier" ||
    parent.type === "ImportNamespaceSpecifier"
  ) {
    return true;
  }
  if (parent.type === "ExportSpecifier" && key === "exported") return true;
  if (key === "id" && DECL_ID_PARENTS.has(parent.type)) return true;
  if (parent.type === "TSTypeParameter" && key === "name") return true;
  return (
    parent.type === "LabeledStatement" ||
    parent.type === "BreakStatement" ||
    parent.type === "ContinueStatement"
  );
};

/** `require(x)`, `module.require(x)`, `import.meta.require(x)` or `require.resolve(x)`. */
const isLoaderCall = (callee: unknown): boolean => {
  if (!isNode(callee)) return false;
  if (callee.type === "Identifier") return callee["name"] === "require";
  if (callee.type !== "MemberExpression" || callee["computed"] === true) return false;
  const object = callee["object"];
  const property = callee["property"];
  if (!isNode(property) || property.type !== "Identifier") return false;
  // module.require(x), import.meta.require(x), globalThis.require(x)
  if (property["name"] === "require") return true;
  // require.resolve(x)
  return (
    property["name"] === "resolve" &&
    isNode(object) &&
    object.type === "Identifier" &&
    object["name"] === "require"
  );
};

/**
 * Parses a file with oxc-parser and collects what it loads. Static imports and
 * re-exports, including `import type` and `export { type X }`, come from oxc's
 * module record. The syntax tree supplies `import()` (runtime and type positions),
 * `require()`, `module.require()`, `import.meta.require()`, `require.resolve()`,
 * `import x = require()` and `declare module "x"`; comments supply triple-slash
 * references (`path`, `types`, `lib`, in any attribute order). Comments and strings
 * are never mistaken for imports.
 */
export const scanModule = (filename: string, source: string): ModuleScan => {
  const result = parseSync(filename, source);
  const specifiers = new Set<string>();
  let nonLiteralLoads = 0;

  for (const entry of result.module.staticImports) specifiers.add(entry.moduleRequest.value);
  for (const entry of result.module.staticExports) {
    for (const item of entry.entries) {
      if (item.moduleRequest) specifiers.add(item.moduleRequest.value);
    }
  }
  const libReferences = new Set<string>();
  const htmlJsxElements = new Set<string>();
  const domGlobals = new Set<string>();
  for (const comment of result.comments) {
    if (comment.type !== "Line" || !TRIPLE_SLASH.test(comment.value)) continue;
    for (const [, name, value] of comment.value.matchAll(ATTRIBUTE)) {
      if (value === undefined) continue;
      if (name === "path" || name === "types") specifiers.add(value);
      else if (name === "lib") libReferences.add(value.toLowerCase());
    }
  }

  const load = (argument: unknown): void => {
    const value = literalString(argument);
    if (value === undefined) nonLiteralLoads += 1;
    else specifiers.add(value);
  };
  // Callee nodes of recognised load calls, so they are not counted as stray loader uses.
  const handled = new WeakSet<object>();
  const markCallee = (callee: AstNode): void => {
    handled.add(callee);
    if (callee.type === "MemberExpression") {
      const object = callee["object"];
      const property = callee["property"];
      if (isNode(object) && object.type === "Identifier") handled.add(object);
      if (isNode(property)) handled.add(property);
    }
  };
  const visit = (value: unknown, parent?: AstNode, key?: string, inPattern = false): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, parent, key, inPattern);
      return;
    }
    if (!isNode(value)) return;
    switch (value.type) {
      case "ImportExpression":
        load(value["source"]);
        break;
      case "CallExpression": {
        const callee = value["callee"];
        const args = value["arguments"];
        if (isNode(callee) && isLoaderCall(callee)) {
          markCallee(callee);
          load(Array.isArray(args) ? args[0] : undefined);
        }
        break;
      }
      case "Identifier": {
        const isKey =
          key === "key" &&
          parent !== undefined &&
          KEY_PARENTS.has(parent.type) &&
          !parent["computed"];
        const idName = String(value["name"]);
        if (LOADER_NAMES.has(idName) && !handled.has(value) && !isKey) {
          nonLiteralLoads += 1;
        }
        if (
          DOM_GLOBALS.has(idName) &&
          !isKey &&
          !inPattern &&
          !isNonGlobalIdentifier(parent, key)
        ) {
          domGlobals.add(idName);
        }
        break;
      }
      case "JSXOpeningElement": {
        const tagName = value["name"];
        if (
          isNode(tagName) &&
          tagName.type === "JSXIdentifier" &&
          typeof tagName["name"] === "string" &&
          /^[a-z]/.test(tagName["name"])
        ) {
          htmlJsxElements.add(tagName["name"]);
        }
        break;
      }
      case "TSImportType":
        load(value["source"]);
        break;
      case "TSExternalModuleReference":
        load(value["expression"]);
        break;
      case "TSModuleDeclaration": {
        const name = literalString(value["id"]);
        if (name !== undefined && !name.includes("*")) specifiers.add(name);
        break;
      }
    }
    for (const [childKey, child] of Object.entries(value)) {
      if (typeof child !== "object" || child === null) continue;
      let childInPattern = inPattern;
      if (
        (value.type === "VariableDeclarator" && childKey === "id") ||
        ((value.type === "FunctionDeclaration" ||
          value.type === "FunctionExpression" ||
          value.type === "ArrowFunctionExpression") &&
          childKey === "params") ||
        (value.type === "CatchClause" && childKey === "param") ||
        (value.type === "ExportNamedDeclaration" &&
          value["source"] !== null &&
          childKey === "specifiers")
      ) {
        childInPattern = true;
      } else if (
        (value.type === "Property" && childKey === "key" && Boolean(value["computed"])) ||
        (value.type === "AssignmentPattern" && childKey === "right") ||
        childKey === "typeAnnotation"
      ) {
        childInPattern = false;
      }
      visit(child, value, childKey, childInPattern);
    }
  };
  visit(result.program);

  return {
    specifiers: [...specifiers].toSorted(),
    nonLiteralLoads,
    libReferences: [...libReferences].toSorted(),
    htmlJsxElements: [...htmlJsxElements].toSorted(),
    domGlobals: [...domGlobals].toSorted(),
    errors: result.errors.map((error) => error.message),
  };
};

const packageNameOf = (specifier: string): { name: string; subpath: string } => {
  const parts = specifier.split("/");
  const count = specifier.startsWith("@") ? 2 : 1;
  const name = parts.slice(0, count).join("/");
  const rest = parts.slice(count).join("/");
  return { name, subpath: rest === "" ? "." : `./${rest}` };
};

const isPlatformSpecifier = (specifier: string): boolean =>
  specifier.startsWith("node:") ||
  specifier === "bun" ||
  specifier.startsWith("bun:") ||
  BUILTINS.has(specifier) ||
  BUILTINS.has(packageNameOf(specifier).name);

type PaseoRole = "client" | "server" | "shared";

const PASEO_WORKSPACE = `${SCOPE}paseo`;

const paseoFileRole = (workspace: Workspace, file: string): PaseoRole | null => {
  if (workspace.name !== PASEO_WORKSPACE) return null;
  const relParts = relative(workspace.dir, file).split(sep);
  if (relParts.join("/") === "client/web.ts") return null;
  const top = relParts[0] ?? "";
  if (top === "client" || /^index\.client\.[cm]?[jt]sx?$/.test(top)) return "client";
  if (top === "server" || /^index\.server\.[cm]?[jt]sx?$/.test(top)) return "server";
  if (top === "shared") return "shared";
  return null;
};

const isPaseoClientTarget = (parts: string[]): boolean => {
  const top = parts[0] ?? "";
  return top === "client" || /^index\.client(?:\.[cm]?[jt]sx?)?$/.test(top);
};

const isPaseoServerTarget = (parts: string[]): boolean => {
  const top = parts[0] ?? "";
  return top === "server" || /^index\.server(?:\.[cm]?[jt]sx?)?$/.test(top);
};

const isTestFile = (workspace: Workspace, file: string): boolean => {
  const rel = relative(workspace.dir, file).split(sep);
  return rel[0] === "test" || rel[0] === "tests" || /\.test\.[cm]?[jt]sx?$/.test(file);
};

const findCycles = (workspaces: Workspace[]): string[][] => {
  const names = new Set(workspaces.map((workspace) => workspace.name));
  const edges = new Map(
    workspaces.map((workspace) => [
      workspace.name,
      [...declaredDependencies(workspace.manifest)].filter((dep) => names.has(dep)).toSorted(),
    ]),
  );
  const cycles: string[][] = [];
  const seen = new Set<string>();
  const state = new Map<string, "visiting" | "done">();
  const stack: string[] = [];
  const visit = (node: string): void => {
    state.set(node, "visiting");
    stack.push(node);
    for (const next of edges.get(node) ?? []) {
      if (state.get(next) === "visiting") {
        const cycle = [...stack.slice(stack.indexOf(next)), next];
        const key = cycle.slice(0, -1).toSorted().join(",");
        if (!seen.has(key)) {
          seen.add(key);
          cycles.push(cycle);
        }
      } else if (!state.has(next)) {
        visit(next);
      }
    }
    stack.pop();
    state.set(node, "done");
  };
  for (const node of [...edges.keys()].toSorted()) if (!state.has(node)) visit(node);
  return cycles;
};

export const checkArchitecture = (rootDir: string): Violation[] => {
  const root = resolve(rootDir);
  const workspaces = discoverWorkspaces(root);
  const byName = new Map(workspaces.map((workspace) => [workspace.name, workspace]));
  const violations: Violation[] = [];

  for (const workspace of workspaces) {
    const { manifest, name } = workspace;
    const report = (rule: ViolationRule, message: string, file?: string): void => {
      violations.push(
        file === undefined
          ? { rule, workspace: name, message }
          : { rule, workspace: name, file: relative(root, file), message },
      );
    };

    if (!name.startsWith(SCOPE)) {
      report("workspace-manifest", `workspace name must start with ${SCOPE}`);
    }
    if (manifest.private !== true) report("workspace-manifest", "workspace must be private");
    const subpaths = exportedSubpaths(manifest);
    if (subpaths.join(",") !== ".") {
      report(
        "workspace-manifest",
        `workspace must export exactly one public entry point "."; found ${JSON.stringify(subpaths)}`,
      );
    }

    const declared = declaredDependencies(manifest);
    for (const dep of [...declared].toSorted()) {
      const target = byName.get(dep);
      if (target) {
        if (target === workspace) {
          report("cycle", `${name} depends on itself`);
        } else if (!ALLOWED_LAYERS[workspace.layer].has(target.layer)) {
          report(
            "forbidden-dependency",
            `${workspace.layer} ${name} must not depend on ${target.layer} ${dep}`,
          );
        }
      } else if (dep.startsWith(SCOPE)) {
        report("undeclared-dependency", `${dep} is not a workspace in this repository`);
      } else if (workspace.layer === "core" && !CORE_EXTERNAL_ALLOWLIST.has(dep)) {
        report(
          "core-dependency",
          `core may depend only on ${[...CORE_EXTERNAL_ALLOWLIST].join(", ")}; found ${dep}`,
        );
      }
    }

    for (const file of listSourceFiles(workspace.dir)) {
      const testFile = isTestFile(workspace, file);
      const paseoRole = testFile ? null : paseoFileRole(workspace, file);
      const scan = scanModule(file, readFileSync(file, "utf8"));
      if (scan.errors.length > 0) {
        report("parse-error", `cannot parse: ${scan.errors[0]}`, file);
      }
      if (scan.nonLiteralLoads > 0) {
        report(
          "non-literal-import",
          "load modules with import or a literal import()/require(); aliasing require or createRequire hides boundaries",
          file,
        );
      }
      if (workspace.layer === "core" && !testFile) {
        for (const lib of scan.libReferences) {
          if (!/^(es|decorators)/.test(lib)) {
            report(
              "platform-import",
              `core must stay runtime-neutral; found lib reference ${lib}`,
              file,
            );
          }
        }
      }
      if (paseoRole === "client") {
        for (const lib of scan.libReferences) {
          if (/^dom(\.|$)/i.test(lib)) {
            report("paseo-boundary", `paseo client must not reference DOM lib ${lib}`, file);
          }
        }
        for (const tag of scan.htmlJsxElements) {
          report(
            "paseo-boundary",
            `paseo client must use React Native primitives, not HTML JSX <${tag}>`,
            file,
          );
        }
        for (const globalName of scan.domGlobals) {
          report(
            "paseo-boundary",
            `paseo client must not reference DOM global ${globalName}`,
            file,
          );
        }
      }
      for (const specifier of scan.specifiers) {
        if (specifier.startsWith(".") || specifier.startsWith("/")) {
          const target = resolve(dirname(file), specifier);
          const rel = relative(workspace.dir, target);
          if (rel.startsWith("..") || resolve(workspace.dir, rel) !== target) {
            report(
              "relative-escape",
              `relative import ${specifier} leaves the workspace; depend on the package instead`,
              file,
            );
            continue;
          }
          if (paseoRole !== null) {
            const targetParts = rel.split(sep);
            if (paseoRole === "client" && isPaseoServerTarget(targetParts)) {
              report("paseo-boundary", `paseo client must not import server ${specifier}`, file);
            } else if (paseoRole === "server" && isPaseoClientTarget(targetParts)) {
              report("paseo-boundary", `paseo server must not import client ${specifier}`, file);
            } else if (
              paseoRole === "shared" &&
              (isPaseoClientTarget(targetParts) || isPaseoServerTarget(targetParts))
            ) {
              report(
                "paseo-boundary",
                `paseo shared must not import client or server ${specifier}`,
                file,
              );
            }
          }
          continue;
        }
        if (isPlatformSpecifier(specifier)) {
          const testRunner = testFile && (specifier === "bun:test" || specifier === "bun");
          if (workspace.layer === "core" && !testRunner) {
            report("platform-import", `core must stay runtime-neutral; found ${specifier}`, file);
          } else if (paseoRole === "client" || paseoRole === "shared") {
            report(
              "paseo-boundary",
              `paseo ${paseoRole} must not import platform module ${specifier}`,
              file,
            );
          }
          continue;
        }
        const { name: dep, subpath } = packageNameOf(specifier);
        const target = byName.get(dep);
        if (target === workspace) {
          report("relative-escape", `import own source by relative path, not ${specifier}`, file);
          continue;
        }
        if (paseoRole !== null) {
          if (
            paseoRole === "client" &&
            (specifier.startsWith("@getpaseo/plugin/server") ||
              specifier.startsWith("@getpaseo/plugin/client/host"))
          ) {
            report(
              "paseo-boundary",
              `paseo client must not import server or internal host runtime ${specifier}`,
              file,
            );
          } else if (
            (paseoRole === "server" || paseoRole === "shared") &&
            (dep === "react" ||
              dep === "react-native" ||
              specifier.startsWith("@getpaseo/plugin/client"))
          ) {
            report(
              "paseo-boundary",
              `paseo ${paseoRole} must not import client runtime ${specifier}`,
              file,
            );
          } else if (paseoRole === "shared" && specifier.startsWith("@getpaseo/plugin/server")) {
            report(
              "paseo-boundary",
              `paseo shared must not import server runtime ${specifier}`,
              file,
            );
          }
        }
        if (!declared.has(dep)) {
          report("undeclared-dependency", `${specifier} is not declared in package.json`, file);
          continue;
        }
        if (target && subpath !== ".") {
          report("deep-import", `import ${dep} through its "." export, not ${specifier}`, file);
        }
      }
    }
  }

  for (const cycle of findCycles(workspaces)) {
    violations.push({
      rule: "cycle",
      workspace: cycle[0] ?? "",
      message: `dependency cycle: ${cycle.join(" -> ")}`,
    });
  }
  return violations;
};

export const formatViolation = (violation: Violation): string =>
  `${violation.rule}: ${violation.workspace}${violation.file ? ` (${violation.file})` : ""}: ${violation.message}`;

if (import.meta.main) {
  const root = resolve(process.argv[2] ?? join(import.meta.dir, ".."));
  const violations = checkArchitecture(root);
  for (const violation of violations) console.error(formatViolation(violation));
  if (violations.length > 0) {
    console.error(`\n${violations.length} architecture violation(s)`);
    process.exit(1);
  }
  console.log(`Architecture OK: ${discoverWorkspaces(root).length} workspaces checked`);
}
