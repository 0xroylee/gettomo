# gettomo agent guide

Bun monorepo for the `gettomo` CLI and `@gettomo/sdk`. Eight `@gettomo/*` workspaces: seven private (`apps/cli` and `packages/{core,platform,runtimes,storage,channels,daemon}`) plus public standalone `packages/sdk`. Bun 1.4.4, TypeScript 7 strict, Effect 4, Oxlint, Biome.

## Commands

```sh
bun install --frozen-lockfile   # setup; commit bun.lock with dependency changes
bun run dev --help              # CLI from source
bun run check                   # fast static, unit, architecture, build, smoke and isolation checks
bun run check:release           # adds full `test:integration` subprocess e2e suite before release
```

Focused checks: `bun run test`, `bun run test:architecture`, `bun run test:smoke`, `bun run test:integration`, `bun run test:isolation`, `bun run typecheck`, `bun run lint`, `bun run format`.

## Boundaries

- Core depends on `effect` only. No `node:`/`bun:` imports, no `process` or `Bun` globals. Adapter-specific database logic lives in adapters and shared Bun or Node operations live in platform.
- Adapters (`runtimes`, `storage`, `channels`, `daemon`) depend on core and platform only, never on each other. Platform depends on no other workspace.
- Import other workspaces by package name through the `"."` export. No subpath or cross-workspace relative imports, and no non-literal `import()`/`require()`.
- Declare every imported package, including type-only imports, in that workspace's `package.json`.

`scripts/architecture.ts` enforces these; extend it and its negative tests when adding a rule.

## Docs

| Doc                    | Covers                                             |
| ---------------------- | -------------------------------------------------- |
| `docs/architecture.md` | Layers, ports, rule-to-enforcement table           |
| `docs/development.md`  | Command table, adding a workspace                  |
| `docs/testing.md`      | Suites, boundary fixtures, core isolation, CI jobs |
| `CONTRIBUTING.md`      | Branches, PRs, commit style, secrets               |

Read a doc when the task needs it; use `rg` for literals.

## Practices

1. **Deliver small changes.** State the observable acceptance condition, implement the shortest production path, run focused checks, then `bun run check`. Claim a speedup only against a measured baseline.
2. **Reuse the owner.** Trace callers before adding a function, port, parser, or fixture. Share one canonical implementation across CLI and chat surfaces (for example, extend `scripts/architecture.ts`, `directory.ts`, `control.ts`, or `panel.ts`) instead of building independent per-surface copies, while keeping existing callers working.
3. **Turn fixes into executable properties.** Keep each bug's original failing case and generalize it over meaningful inputs. Example: `tests/architecture/boundaries.test.ts` builds one valid fixture that must pass, then breaks exactly one rule per case and asserts only that rule fails.
4. **Start with e2e.** Exercise the supported entry point first: the built `gettomo` executable or `bun run dev` (see `tests/integration`). Drop to unit tests only when e2e cannot observe the behavior, and say why.
5. **Test implicit invariants.** State each property's domain and consequence, for example "core builds with only its declared dependencies" (`scripts/check-core-isolation.ts`). Keep confirmed defects as regressions and report unproven claims.
6. **Load context on demand.** Keep this file short. Read the local `AGENTS.md` in `apps/cli`, `packages/*`, or `tests/integration` before searching a directory, and keep area-specific rules and owner maps there.
