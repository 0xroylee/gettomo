# @gettomo/sdk agent guide

## Module owners

| Area | Owner |
| --- | --- |
| Persistent `gettomo rpc` stdio client: `catalog`, `ask`, `resume`, `thread`, `stop`, `AsyncDisposable` | `src/client.ts` |
| Stateless messenger helpers: `sanitizeThreadContext`, `renderTurnChecklist`, `extractTurnAnswer`, `splitMessage` | `src/helpers.ts` |
| Public `TomoError`, error codes, exit status mapping, and wire types | `src/errors.ts`, `src/types.ts` |
| Unit, tarball, and subprocess e2e checks | `test/client.test.ts`, `test/helpers.test.ts`, `bun run package:sdk`, `tests/integration/rpc-sdk.test.ts` |

## Invariants

1. **Standalone Node 20+ and Bun 1.4.4+ package.** `scripts/architecture.ts` enforces zero runtime dependencies, zero `@gettomo/*` imports, and zero `bun:*` modules or `Bun` globals in `src/`; use `node:*` built-ins only and verify tarball output with `bun run package:sdk`.

`[Symbol.asyncDispose]` is attached at runtime when `Symbol.asyncDispose` exists. Published ES2022 declarations expose `close(): Promise<void>`, so strict `lib: ["ES2022"]` consumers need no additional lib flags.
