# Contributing

## Workflow

1. Open or pick an issue. Use the **Delivery task** template and state how we will know the change worked.
2. Branch from `develop`. Name the branch after the change, such as `feat/telegram-channel` or `fix/cli-exit-code`.
3. Make a small change with tests. Run `bun run check` before you push.
4. Open a pull request against `develop` using the template. CI must pass the `check` status.
5. Every pull request gets an independent review before merge. The reviewer did not write the change.

`develop` is the integration branch. Do not push to it directly.

## What a change must keep true

- `bun install --frozen-lockfile` succeeds. Commit `bun.lock` with any dependency change, and pin exact versions.
- Core stays runtime-neutral. It depends on `effect` only and imports no `node:` or `bun:` modules.
- Adapters (`runtimes`, `storage`, `channels`) depend on core and never on each other.
- Workspaces import each other through the package name and its public `"."` export only.

[docs/architecture.md](docs/architecture.md) explains the rules and [docs/testing.md](docs/testing.md) shows how they are checked.

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org): `feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `chore:`. Keep the subject under 72 characters.

## Secrets

Never commit credentials, tokens or `.env` files. CI runs without personal service credentials. A test that needs an external service must use a local fake.
