# Development

## Setup

Install [Bun](https://bun.sh) 1.4.4 or newer (`packageManager` in `package.json` pins the version CI uses).

```sh
bun install --frozen-lockfile
bun run check
```

`--frozen-lockfile` fails if `bun.lock` does not match the manifests. When you change dependencies, run `bun install` and commit `bun.lock`. `bunfig.toml` pins exact versions on `bun add`.

## Commands

Run these from the repository root.

| Command                                          | What it does                                                                                      |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `bun run dev [args]`                             | Run the `gettomo` CLI from source, such as `bun run dev --help`. Exits when the command finishes. |
| `bun run --filter @gettomo/cli dev:watch` | Run the CLI from source and restart on changes.                                                   |
| `bun run build`                                  | Bundle every workspace to its `dist/`. The CLI becomes `apps/cli/dist/gettomo.js`.                |
| `bun run typecheck`                              | Type check root scripts and tests, then every workspace with its own `tsconfig.json`.             |
| `bun run lint`                                   | Oxlint, warnings fail.                                                                            |
| `bun run format`                                 | Biome formats files in place.                                                                     |
| `bun run format:check`                           | Biome reports unformatted files and fails.                                                        |
| `bun run test`                                   | Unit tests in every workspace.                                                                    |
| `bun run test:coverage:sdk`                      | Run SDK unit and integration tests and enforce the 90% SDK line coverage floor.                  |
| `bun run test:architecture`                      | Boundary checker on this repo, then its negative tests.                                           |
| `bun run test:smoke`                             | Builds the CLI and runs the fast CLI smoke and release verification tests.                        |
| `bun run test:e2e`                               | Runs [e2e.com checks](testing.md#cli-and-sdk-journeys-with-e2ecom) against both local release archives. |
| `bun run test:integration`                       | Builds the CLI, then runs smoke and end-to-end tests against the executable (scripted runtime).   |
| `bun run test:isolation`                         | Builds and tests core in a copy that contains only core.                                          |
| `bun run test:live`                              | Live smoke against a Paseo daemon; skipped unless `GETTOMO_LIVE_PASEO_URL` is set. Not in `check`. |
| `bun run check`                                  | Fast check: format, lint, typecheck, unit tests, architecture, build, SDK coverage, `test:smoke` and `test:isolation`. |
| `bun run check:release`                          | Runs `check` plus the full `test:integration` subprocess end-to-end suite before release.         |

## npm distribution

Follow [the release guide](release.md) to build and verify `dist/release/gettomo-<v>.tgz`. Publish only the verified archive. The seven private workspaces use dependency links that resolve inside the repository.

## Add a workspace

1. Create `packages/<name>` (or `apps/<name>`) with `package.json`, `src/index.ts`, `test/` and a `tsconfig.json` that extends `../../tsconfig.base.json`.
2. Name it `@gettomo/<name>`, set `"private": true` and `"exports": {".": "./src/index.ts"}`.
3. Add `build`, `typecheck` and `test` scripts like the existing workspaces.
4. Declare each dependency, using `"workspace:*"` for internal packages. A package in `packages/` other than core is an adapter: it may depend on core only.
5. Run `bun install` and `bun run check`.

## Editor

Use an editor with TypeScript 7 support and the Biome extension. Biome formats the code and Oxlint checks it.
