# Testing

All tests use `bun test`. Every suite runs without network access to external services and without credentials.

## Suites

| Suite          | Location                                        | Command                     |
| -------------- | ----------------------------------------------- | --------------------------- |
| Unit           | `apps/*/test`, `packages/*/test`                | `bun run test`              |
| Architecture   | `scripts/architecture.ts`, `tests/architecture` | `bun run test:architecture` |
| Integration    | `tests/integration`                             | `bun run test:integration`  |
| Core isolation | `scripts/check-core-isolation.ts`               | `bun run test:isolation`    |

Unit tests import a workspace through its public entry point (`src/index.ts`). Core tests provide fake implementations of the ports as Effect layers.

## Architecture tests

`bun scripts/architecture.ts` checks this repository and exits 1 on any violation. `tests/architecture/boundaries.test.ts` writes small fixture repositories to a temporary directory and asserts that the checker rejects each deliberate violation:

- an adapter that declares and imports another adapter
- core depending on an adapter, and the cycle that creates
- an undeclared package, including `import type`, multi-line `import { type X }`, `export { type X } from`, `import("x")` types, imports in `.d.ts` files, `/// <reference types>` and `declare module "x"` augmentations
- a deep import (`@uragentfriends/core/src/internal.ts`), a named export subpath and imports through it, and a relative import into another workspace
- a non-literal `import(driver)` or template-literal `require()` in core, and a literal `require("node:fs")`
- `node:` and `bun:` imports in core, and a platform package declared by core
- a workspace without `"private": true` or a public export

Further cases confirm that a comment between `from` and the specifier, or inside `import ( ... )`, cannot hide a load; that triple-slash references are read in any attribute order; that `module.require`, `import.meta.require` and `require.resolve` are loads; that aliasing `require` or using `createRequire` is rejected; that core cannot reference `lib="dom"`; and that a file which does not parse is reported. Control cases confirm that a literal `import("@uragentfriends/core")` of a declared package passes, and that imports mentioned only in comments or strings are ignored.

The valid fixture must pass, so each negative case shows one rule failing.

## Core isolation

`scripts/check-core-isolation.ts` copies the repository to a temporary directory, installs with `--frozen-lockfile --filter @uragentfriends/core`, and deletes every other workspace. It then checks that core resolves only `effect`, type checks core source with no platform types, runs core tests and builds core. It also requires core's `tsconfig.json` to keep `"types": []` without a `lib` override, and scans the built bundle: core may load only `effect`, through literal specifiers. Finally it runs canaries that must fail: the type check must reject a file that uses `process` and one that imports `@uragentfriends/runtimes`, and the bundle check must reject a hidden `import(driver)` of `bun:sqlite`. Pass `--keep` to inspect the copy.

## CLI smoke tests

`tests/integration/cli-smoke.test.ts` builds the CLI, checks the `friends` bin and its `#!/usr/bin/env bun` shebang, runs `--help`, `--version` and an unknown option against the built file, and runs `bun run dev --help`. Each process has a 20 second timeout.

## CI

`.github/workflows/ci.yml` runs on every pull request and on pushes to `develop`:

- `verify` installs with the frozen lockfile and runs `bun run check`.
- `core-isolation` calls the reusable `.github/workflows/core-isolation.yml` on a clean runner.
- `check` passes only if both succeeded. It is the required status check.

CI compares nothing with the base commit, so it also works for the first pull request into an empty `develop`.
