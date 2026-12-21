# Architecture

## Layers

```
apps/cli ──► packages/runtimes ──┐
   │     ──► packages/storage  ──┼──► packages/core ──► effect
   │     ──► packages/daemon   ──┤
   │     ──► packages/channels ──┘
   └────────────────────────────────►
```

| Layer   | Workspaces                                                   | May depend on     |
| ------- | ------------------------------------------------------------ | ----------------- |
| core    | `packages/core`                                              | `effect` only     |
| adapter | `packages/runtimes`, `packages/storage`, `packages/channels`, `packages/daemon` | core              |
| app     | `apps/*`                                                     | core and adapters |

Core defines ports as Effect services and implements the orchestration (`Friends.*` in `packages/core/src/service.ts`) against them:

| Port             | Responsibility                                                                     | Adapter                                        |
| ---------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------- |
| `FriendRegistry` | Friend directories (`friend.yaml`, `ROLE.md`, `MEMORY.md`) and group files          | `makeFileRegistry` in `packages/storage`       |
| `Ledger`         | Tasks, delivery receipts, session links and coordinator decisions                  | `makeSqliteLedger` (`bun:sqlite`)              |
| `AgentRuntime`   | Host identity, provider catalog, start, send, await a turn, inspect a session      | `makePaseoRuntime`, `makeScriptedRuntime`      |
| `HostEnv`        | Working directory, clock and ID generation, which core cannot read itself          | provided by the CLI                            |

`makeScriptedRuntime` is a local runtime for tests. The CLI uses it only when `FRIENDS_RUNTIME=scripted` is set explicitly; otherwise it uses Paseo.

Every failure is a `FriendsError` with a code (`invalid`, `not-found`, `blocked`, `conflict`, `uncertain`, `unavailable`, ...). The CLI maps each code to a documented exit status. An adapter package implements ports and exports an `AdapterDescriptor`. The app chooses implementations and provides them as layers.

## Delivery

A dispatch first claims `(scope, request ID)` in the ledger inside one `BEGIN IMMEDIATE` transaction. The claim creates the task and a `sending` receipt. Only the process that wins the claim contacts the runtime. A new session's agent ID is generated and stored before the request is sent, so the session can always be found by that ID later.

| Outcome                                                         | Receipt     | Retry with the same request ID           |
| --------------------------------------------------------------- | ----------- | ---------------------------------------- |
| The runtime confirmed, or the session exists when looked up      | `delivered` | Returns the existing task; nothing sent  |
| The runtime definitely did not act (unreachable, rejected, busy) | `failed`    | Exactly one retry re-claims it and sends |
| Anything else (timeout, dropped connection)                      | `uncertain` | Exits 5; nothing sent                    |
| Another attempt holds the claim                                  | `sending`   | Exits 5; nothing sent                    |

`friends resume` settles an unconfirmed new session by looking it up under its stored ID, and never resends. `friends link` attaches a session by hand. Each task and session records the runtime host ID, and core checks it before awaiting, continuing, reconciling or linking. A delivered receipt is never downgraded.

The receipt message ID is both the create idempotency key and the client message ID. A session becoming idle only signals when to read the authoritative timeline. For a dispatched turn, require the latest whole turn to contain the matching user message and a subsequent assistant reply with the same turn ID. An unmatched result cannot drive delegation. Keep the confirmed receipt and leave the task unsettled. A manual attachment is an explicit snapshot of an existing session, never a source of unverified group assignments.

A conversation is a first task plus every task linked to it by parent (follow-ups and delegated tasks). Before any runtime call on existing work (`resume`, `link`, settling assignments, a repeated request ID), including the host lookup, and inside every claim that reuses a request or adds a task to a conversation, the ledger's integrity guard (`Ledger.conversation`) walks the parent links to the first task, refusing a cycle or a missing parent, and decodes every task, receipt, session link and coordinator decision in that conversation. Any failure is `blocked` (exit 4) and nothing is changed. Tasks in other conversations are not read, so unrelated work stays usable.

Group requests go to the lead with its role and the member roster (names, presets, descriptions). No memory goes into this prompt, not even the lead's own: the lead's reply becomes instructions for members, so private notes could otherwise be relayed. A direct ask opens with the friend's own `MEMORY.md`, and a delegated task opens with the worker's own `MEMORY.md` plus the lead's instructions. This isolates memory files, not model output: a friend can still repeat what it was told, and no filesystem sandbox is added around agents. Core parses the last `friends-assignments` block in the lead's reply. Each valid assignment is claimed under the request ID `<member>:<hash of instructions>` in scope `delegate:<first turn of the conversation>`, so settling a turn again, or two turns of one conversation settling at the same time, never dispatches the same assignment twice; a later turn that repeats it records a rejected decision naming the earlier task. A turn's stored decisions are authoritative: settling the turn again reports the outcome already recorded. A recorded assignment never authorizes a new send on its own: a failed child is retried only while the member still passes validation. A later turn that repeats an assignment reports whether the earlier one was delivered, is still being sent, or is unconfirmed. An unreadable worker file blocks the turn instead of becoming a rejected decision. Delegated replies are never parsed for assignments, and groups cannot contain groups.

Core is runtime-neutral: no `node:` or `bun:` imports, no platform globals such as `process` or `Bun`, and no platform packages. Bun-specific code, including `bun:sqlite` storage, belongs in an adapter. The `friends` CLI runs on Bun.

## Local coordinator

The CLI composes the daemon with the same Effect services as interactive commands. Keep the background process separate from the Paseo host. Stopping it requests shutdown of its recorded instance without signalling a user-supplied PID. A dedicated SQLite write lock elects one process per home and releases on process death. Keep the queue in a separate database so the lock does not block commands.

Use a Paseo directory subscription as a wake-up signal and reconcile from a full snapshot after reconnect or on the fallback timer. A directory transition to idle can mean a reply is available. It cannot confirm which prompt completed. Collect replies only for explicitly queued individual work, and leave approval decisions and group settlement to the user. The watch filter limits stored notifications, not job authorization.

Jobs use the original host, directory and target. The job token and occurrence deadline identify one delivery. A restart can find the Friends receipt before the next deadline has been recorded. Reconcile that receipt, preserve unconfirmed work for inspection and never resend an ambiguous occurrence. Keep the previous deadline when calculating cadence to avoid drifting after a late run.

## Slack

The CLI starts an optional channel worker after the coordinator acquires its home lock. The worker uses the same Effect services as the CLI. A read-only event cursor supplies watched-session changes without importing the daemon from channels.

The [Slack adapter](slack.md) uses the Chat SDK Socket Mode transport. Filter the raw envelope before acknowledging it so the workspace, bot authorization and owner are available when persisting the request. Slack can deliver one message as both a mention and a message event. Use the message timestamp and channel in the paired workspace for deduplication. A thread owns its task chain and binding revision. A Slack follow-up must never select a session by similarity.

## Live sessions and routing

The runtime projects directory pages to host-local session metadata. Keep titles and status separate from task state. A provider may be idle before the CLI collects its reply. A live session may have no local task at all. Directory reads neither attach nor wake agents. Do not put credentials, model output, or the raw provider snapshot in the directory.

Automatic reuse is opt-in on `ask`. Rank only local asks with the same target, lead or Friend, and live model. Recheck the selected session's last message ID before sending. A retry uses the original ask receipt across both new and reused sessions. This keeps the original decision stable if membership, topics or availability change. Slack roots always start fresh and thread replies use their explicit parent. The `slack:` and `daemon:` request ID prefixes identify adapter work. A CLI request using either prefix also opts that session out of automatic reuse.

Routing compares distinct topic words from the title and recent local prompts. It uses Friend descriptions only to break ties. Read the runtime status and local receipt state before sending. A higher-ranked busy session blocks a send instead of silently switching to a lower-ranked idle one. An explicit task number remains available when automatic matching is inappropriate.

A routed request ID belongs to its original target and captured session. Retrying a send checks the stored binding and current membership before using the existing dispatch and receipt machinery. Never rank the same delivered request again. The ledger must reject conflicting session bindings even if concurrent callers ranked different sessions before the first claim.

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
