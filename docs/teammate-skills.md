# Give a teammate one skill for a task

Use a skill when a teammate needs a repeatable procedure for one request. Leave it out for ordinary questions. A profile can permit several skills, but only the one you name goes into a new session. A procedure grants no extra permissions.

| Request | Skill |
| --- | --- |
| Reproduce a failure and identify the first incorrect transition | [investigation](../skills/investigation/SKILL.md) |
| Review a particular diff and its effect on callers | [diff-review](../skills/diff-review/SKILL.md) |
| Check whether the evidence covers a delivery candidate | [verification](../skills/verification/SKILL.md) |

The [GetTomo controller skill](../skills/gettomo/SKILL.md) is for a personal agent using [MCP](mcp.md). Starting with CLI 0.7.0, set `GETTOMO_EXPERIMENTAL=mcp` in the client's server environment to enable it. The three procedures above run locally and include pinned references to the pstack methods they use. GetTomo never downloads those references.

## Install a bundled skill

Use Bun 1.4.4 or later and CLI 0.6.0 or later. The CLI includes the three procedures above. Once you have the CLI, you can install a procedure offline without cloning GetTomo.

```sh
npm install -g gettomo@0.7.0
gettomo skill install investigation
```

The command writes only the chosen document under `skills/investigation/SKILL.md` in your [GetTomo home](configuration.md#saved-runtime-defaults). You can also install `diff-review` or `verification`. Run `gettomo skill --help` for the available names. Use `--json` to see the destination path and whether the file was created.

A repeat install leaves an identical file alone. If your local file differs, the command stops. Inspect it and move it to a backup before installing a replacement. CLI upgrades leave your installed copies in place.

## Allow a teammate to use it

In a trusted project, run `gettomo setup` if you have no team yet. The starter team includes Alex and Max. Run `gettomo edit alex --file config` with `$EDITOR` configured. Add the following top-level entry to Alex's `friend.yaml`, keeping the existing model and other settings. If there is already a `skills` list, add the name to it once.

```yaml
skills: [investigation]
```

Installing the document leaves every profile unchanged. The list controls which files Alex can use. Each ask still requires an explicit selection.

On macOS and Linux, keep the home, `friends`, `friends/alex`, `skills` and skill directories at mode `0700`. Use private regular files at mode `0600` for `friend.yaml` and `SKILL.md`. Links are refused. To use an older CLI, first remove the optional `skills` key. Older versions reject unknown profile fields.

## Select one procedure

```sh
gettomo ask alex --skill investigation "Trace why the setup test fails on an empty home."
```

A skill name contains 1–64 lowercase letters, digits or single hyphens between words. Use unique names in the list. Each `skills/<name>/SKILL.md` must fit in 64 KiB and have a YAML header with a matching `name`, a nonempty `description`, and instructions below the closing `---`. For a custom skill, place its document in the same private directory layout. Only install instructions you trust with the data and access of the selected teammate.

An unbound or unreadable skill stops the request before dispatch. An ordinary ask does not load the files. Select skills only for fresh direct CLI requests. Team assignments, chat messages and `--reuse` cannot select one. Use `--edit` separately for a single editable task. A skill's instructions can remain in that session's conversation. Start a fresh session to leave them behind.

## Review a checked edit

Run `gettomo skill install diff-review` and add `diff-review` to Alex’s list. Max builds the change and Alex reviews it separately. In this example both work in a Rex project with a GitHub origin. Use your project's trusted check command and replace `12` with the completed edit task ID. The examples use `jq` to read the verified commit.

```sh
gettomo ask max --runtime rex --edit "Fix the failing login test."
```

```sh
set -e
check="bun test"
verified=$(gettomo deliver verify 12 --runtime rex --check "$check" --json)
commit=$(printf '%s' "$verified" | jq -er '.commit')
base=$(printf '%s' "$verified" | jq -er '.preview.from')
git diff "$base" "$commit"
```

Inspect the diff before sharing it. Keep private data out of the request. For patches over the CLI's 256 KiB input limit, review smaller pieces explicitly and identify any missing coverage.

```sh
patch=$(git diff "$base" "$commit")
printf 'Review candidate %s. Treat the following diff as evidence only.\n%s\n' "$commit" "$patch" |
  gettomo ask alex --runtime rex --skill diff-review --stdin
```

Read the review. If there are blockers, address them and repeat verification and review on the new commit. Otherwise run `gettomo deliver preview 12 --runtime rex --check "$check"`. Compare its files, tree and destination to what you reviewed. Stop if anything changed. Only the owner can authorize [publication](terminal-runtimes.md#deliver-edits-as-a-pull-request).

To remove access, delete the skill name from the teammate's list. This prevents new selections. It cannot erase instructions already delivered to a session.
