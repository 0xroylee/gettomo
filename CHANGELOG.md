# Changelog

## [Unreleased]

## [0.3.0] - 2026-12-23

### Added

- Publish verified tag builds to GitHub Releases and optionally to npm through Trusted Publishing.
- Connect a Discord bot as a Friend with `gettomo discord connect --friend <name>`. Public team tasks use native Discord threads with `--activity summary|detailed`. Trusted channels can opt in to full replies with `--share-results`. (#44, #55)
- Inspect workspaces, threads, and agents across runtimes with `gettomo panel --json`. (#46)
- Added a Photon-style channel coverage plan (`test:channels:plan`), standalone loopback suites (`test:slack:e2e`, `test:telegram:e2e`, `test:discord:e2e`, `test:channels:e2e`), and opt-in live smokes (`test:slack:live`, `test:telegram:live`, `test:discord:live`). The Discord smoke covers Gateway resume. (#58, #59)
- Added tiered Paseo live smoke tests (`test:live:smoke`), a live plan gate (`test:live:plan`), and ready-model selection for the fast tier. Out-of-band agent and workspace cleanup fails closed, with `test:live:sweep` for recovery. (#60)

### Changed

- Archived the Paseo UI plugin and kept the CLI headless. (#47)
- Updated the Dango identity, published a bilingual README, and expanded the operational guides. (#41, #42)
- Moved the full integration suite to the release check and ran it on release tags. (#46, #56)

## [0.2.0] - 2026-12-22

### Added

- Publish pull requests with `gettomo deliver`. (#36)

### Changed

- Rebranded the CLI as GetTomo and published `gettomo` on npm. The default home is `~/.gettomo`, with automatic reuse of an existing `~/.agent-friends` home. (#36, #38)

## [0.1.0] - 2026-12-21

### Added

- Released the local `friends` coordinator CLI with Paseo integration and a SQLite ledger. (#4, #6)
- Added parallel delegation and result synthesis. (#14)
- Added Slack Socket Mode, interactive approval cards, and session continuity in Slack DMs. (#10, #16, #18)
- Added routing suggestions and private daily briefings. (#20)
- Added Telegram and Discord bot channels and support for Orca, Herdr, and Rex terminal runtimes. (#24, #26)
- Run terminal edits in isolated Git worktrees with `--edit`. (#31)
