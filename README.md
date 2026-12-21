# uragentfriends

`friends` is a command-line tool for running AI agent friends (bots) on Bun. This repository holds the workspace foundation: package boundaries, tooling and checks. Product features land in later changes.

## Quick start

You need [Bun](https://bun.sh) 1.4.4 or newer.

```sh
bun install --frozen-lockfile
bun run dev --help      # run the CLI from source
bun run check           # every check CI runs
```

Build the executable and run it:

```sh
bun run build
./apps/cli/dist/friends.js --version
```

## Workspaces

| Workspace           | Package                    | Role                                                                                   |
| ------------------- | -------------------------- | -------------------------------------------------------------------------------------- |
| `apps/cli`          | `@uragentfriends/cli`      | The `friends` executable. Wires adapters into core.                                    |
| `packages/core`     | `@uragentfriends/core`     | Domain model and ports (`AgentRuntime`, `Storage`) built on Effect 4. Runtime-neutral. |
| `packages/runtimes` | `@uragentfriends/runtimes` | Agent runtime adapters. Depends on core only.                                          |
| `packages/storage`  | `@uragentfriends/storage`  | Storage adapters. Depends on core only.                                                |
| `packages/channels` | `@uragentfriends/channels` | Chat channel adapters. Depends on core only.                                           |

`presets/` holds agent friend presets once product features add them.

## Documentation

| Doc                                          | Covers                                             |
| -------------------------------------------- | -------------------------------------------------- |
| [docs/architecture.md](docs/architecture.md) | Layers, dependency rules and how they are enforced |
| [docs/development.md](docs/development.md)   | Setup, commands and adding a workspace             |
| [docs/testing.md](docs/testing.md)           | Test suites, boundary tests, core isolation and CI |
| [CONTRIBUTING.md](CONTRIBUTING.md)           | Branches, pull requests and review                 |
