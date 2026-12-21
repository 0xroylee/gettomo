# Architecture

## Layers

```
apps/cli ──► packages/runtimes ──┐
   │     ──► packages/storage  ──┼──► packages/core ──► effect
   │     ──► packages/channels ──┘
   └────────────────────────────────►
```

| Layer   | Workspaces                                                   | May depend on     |
| ------- | ------------------------------------------------------------ | ----------------- |
| core    | `packages/core`                                              | `effect` only     |
| adapter | `packages/runtimes`, `packages/storage`, `packages/channels` | core              |
| app     | `apps/*`                                                     | core and adapters |

Core defines ports as Effect services. `AgentRuntime` asks a runtime for a reply. `Storage` gets, sets and removes string values by key. Errors are tagged (`RuntimeError`, `StorageError`) so callers can recover with `Effect.catchTag`. An adapter package implements a port and exports an `AdapterDescriptor`. The app chooses implementations and provides them as layers.

Core is runtime-neutral: no `node:` or `bun:` imports, no platform globals such as `process` or `Bun`, and no platform packages. Bun-specific code, including `bun:sqlite` storage, belongs in an adapter. The `friends` CLI runs on Bun.

## Rules and enforcement

| Rule                                                                                                | Enforced by                                                              |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Every workspace is private, named `@uragentfriends/*` and exports exactly one entry point, `"."`                   | `scripts/architecture.ts`                                                |
| A workspace depends only on layers allowed above; adapters never depend on each other               | `scripts/architecture.ts` (`forbidden-dependency`)                       |
| No dependency cycles                                                                                | `scripts/architecture.ts` (`cycle`), Oxlint `import/no-cycle`            |
| Every imported package, including type-only imports, re-exports and `.d.ts` files, is declared in that workspace's `package.json` | `scripts/architecture.ts` (`undeclared-dependency`), Bun isolated linker |
| Imports between workspaces use the package root, not `@uragentfriends/x/sub`, `/src/...` or `../../x` | `scripts/architecture.ts` (`deep-import`, `relative-escape`)             |
| Core declares only `effect` and imports no platform modules                                         | `scripts/architecture.ts` (`core-dependency`, `platform-import`)         |
| Core source uses no platform globals                                                                | `packages/core/tsconfig.json` sets `"types": []`                         |
| `import()` and `require()` take one string literal, so no load hides from the checker               | `scripts/architecture.ts` (`non-literal-import`)                         |
| Core builds and tests with nothing but its own dependencies, and its bundle loads only `effect`     | `scripts/check-core-isolation.ts`                                        |

`bunfig.toml` selects Bun's isolated linker, so a workspace can resolve only the packages it declares. The checker adds the rules a linker cannot see, such as layer direction and type-only imports. It parses every `.ts`, `.tsx`, `.mts`, `.cts`, `.d.ts` and JavaScript source file in a workspace with [oxc-parser](https://www.npmjs.com/package/oxc-parser): static imports and re-exports come from oxc's module record, and `import()`, `require()`, `module.require()`, `import.meta.require()`, `require.resolve()`, `import x = require()`, `import("x")` types, `declare module "x"` and triple-slash `path`, `types` and `lib` references come from the syntax tree and comments. Any other use of `require` or `createRequire` counts as a `non-literal-import`. Core may reference only `es*` libs. Comments and strings never count as imports, and a file that fails to parse is a `parse-error` violation.

## Limits

The checker is a guardrail for maintainers, not a sandbox for untrusted code. It covers the static module forms listed above in workspace source files. It does not try to catch deliberate evasion outside those forms, for example module names assembled inside `eval` or `new Function` strings, generated code, or loads through globals reached by computed property names. Tooling configuration such as `tsconfig.json` is reviewed by people; the isolation script additionally requires core's `tsconfig.json` to keep `"types": []` and not override `lib`.

## Package exports

Workspaces export TypeScript source (`"exports": {".": "./src/index.ts"}`). Bun runs it directly, so there is no prebuild step in development. `bun run build` bundles each library to `dist/` to prove it compiles alone, and bundles the CLI into one executable, `apps/cli/dist/friends.js`, targeting Bun.

## TypeScript

All workspaces extend `tsconfig.base.json`: TypeScript 7 strict mode with `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`, `erasableSyntaxOnly` and `noPropertyAccessFromIndexSignature`. Type checking is `noEmit`; Bun handles transpiling and bundling.
