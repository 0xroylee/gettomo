# Local CLI releases

## Build

With dependencies already installed, run this command from the repository root.

```sh
bun run package:cli
```

The command bundles the CLI with Bun in a new temporary directory, packs it there with an empty npm configuration and prints the tarball path on its last line. It writes only `dist/release/friends-<v>.tgz` and `dist/release/friends-<v>.json`. Other files in `dist` stay as they are. The JSON file records the package name, version, filename, byte size, SHA-256 digest and archive entries.

To stage a test release under another version, add `--version`, for example `bun scripts/package-cli.ts --version 0.1.1-rc.1`. Only the version reported by `friends --version` and the manifest change.

The tarball contains the Bun executable `friends.js`, the npm manifest, and a README with standalone install steps and links to the full documentation. Workspace manifests, workspace links, source files, credentials, and local Friends state stay out of the package. The verifier refuses an archive with any other file, a dependency or workspace reference, a credential value such as a Slack or GitHub token or private key, or a build machine's home directory path.

## Verify and install

Run verification with Bun and npm available. Pass a previous tarball to exercise upgrade and rollback with saved tasks, a queued run and a project note, or omit `--previous` for a fresh install check.

```sh
bun scripts/verify-release.ts dist/release/friends-<v>.tgz --previous <old.tgz>
```

The verifier takes a private copy of each input and uses it for the audit and all installs, so another build can replace an archive without affecting an ongoing check. It requires `friends-<v>.json` next to the tarball. It checks the name, version, size and SHA-256 and stops on any difference or a missing manifest, before anything from the archive runs. A previous tarball from an older release may lack its manifest; when one is present, it is checked the same way. It then installs offline into temporary prefixes and runs the CLI with a scripted runtime outside the checkout. Use `--keep` to preserve the temporary files for inspection.

Use a user-owned prefix to install the verified tarball.

```sh
npm install -g --prefix ~/.local <tgz> --offline --no-audit --no-fund --no-update-notifier
```

Put `~/.local/bin` on your `PATH` and keep Bun available there or elsewhere on `PATH`. The local workflow requires no network access, uses no registry credentials, and creates no Git tags.

## Upgrade and roll back

1. From the original project directory, run `friends daemon stop`.
2. Back up the entire `FRIENDS_HOME` directory. The default is `~/.agent-friends`.
3. Install the new tarball into the same prefix and run `friends daemon start` from the original project directory.

To roll back, stop the daemon and reinstall the previous tarball into the same prefix. Restore the home backup if the newer version changed stored data, then start the daemon again. This release keeps `friends.db` and `coordinator.db` in their existing formats. Older versions ignore its new `projects.db` (project notes) and `runs.db` (queued group runs).
