# Local CLI releases

## Build

With dependencies already installed, run the full release check before packaging from the repository root.

```sh
bun run check:release
bun run package:cli
```

`.github/workflows/release-e2e.yml` runs the same sequence on `v*` tag pushes and `workflow_dispatch`.

The command bundles the CLI with Bun in a new temporary directory, packs it there with an empty npm configuration and prints the tarball path on its last line. It writes only `dist/release/gettomo-<v>.tgz` and `dist/release/gettomo-<v>.json`. Other files in `dist` stay as they are. The JSON file records the package name, version, filename, byte size, SHA-256 digest and archive entries.

To stage a test release under another version, add `--version`, for example `bun scripts/package-cli.ts --version 0.3.1-rc.1`. Only the version reported by `gettomo --version`, the manifest, and the packaged README change.

The tarball contains the Bun executable `gettomo.js`, the npm manifest, and a README with standalone install steps and links to the full documentation. Workspace manifests, workspace links, source files, credentials, and local GetTomo state stay out of the package. The verifier refuses an archive with any other file, a dependency or workspace reference, a credential value such as a Slack or GitHub token or private key, or a build machine's home directory path.

## Verify and install

Run verification with Bun and npm available. Pass a previous tarball to exercise upgrade and rollback with saved tasks, a queued run and a project note, or omit `--previous` for a fresh install check.

```sh
bun scripts/verify-release.ts dist/release/gettomo-<v>.tgz --previous <old.tgz>
```

The verifier takes a private copy of each input and uses it for the audit and all installs, so another build can replace an archive without affecting an ongoing check. It requires `gettomo-<v>.json` next to the tarball. It checks the name, version, size and SHA-256 and stops on any difference or a missing manifest, before anything from the archive runs. A previous tarball from an older release may lack its manifest; when one is present, it is checked the same way. It then installs offline into temporary prefixes and runs the CLI with a scripted runtime outside the checkout. Use `--keep` to preserve the temporary files for inspection.

Use a user-owned prefix to install the verified tarball.

```sh
npm install -g --prefix ~/.local <tgz> --offline --no-audit --no-fund --no-update-notifier
```

Put `~/.local/bin` on your `PATH` and keep Bun available there or elsewhere on `PATH`. The local workflow requires no network access, uses no registry credentials, and creates no Git tags.

## Upgrade and roll back

1. In the original project directory, stop the coordinator with `gettomo daemon stop`, or `friends daemon stop` when upgrading from 0.1.0.
2. Back up the whole data directory. GetTomo uses `--home`, then `GETTOMO_HOME`, then `FRIENDS_HOME`. With no override it reuses an existing `~/.agent-friends` or starts in `~/.gettomo`.
3. Install the verified archive or run `npm install -g gettomo`. Check `gettomo --version` and `gettomo tasks` before running `gettomo daemon start` in the same directory.

To roll back, stop the coordinator and reinstall your previous archive. Use your saved local archive for version 0.1.0. The npm package named `friends` belongs to another project. Restore the backup if needed and start the previous coordinator. The registry, `friends.db`, `coordinator.db`, `projects.db` and `runs.db` keep their on-disk names.
