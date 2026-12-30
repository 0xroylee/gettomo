# Give a teammate one skill for a task

Use a skill when a teammate needs a repeatable procedure for one request. Leave it out for ordinary questions. A profile can permit several skills, but only the one you name goes into a new session. A procedure grants no extra permissions.

| Request | Skill |
| --- | --- |
| Reproduce a failure and identify the first incorrect transition | [investigation](../skills/investigation/SKILL.md) |
| Review a particular diff and its effect on callers | [diff-review](../skills/diff-review/SKILL.md) |
| Check whether the evidence covers a delivery candidate | [verification](../skills/verification/SKILL.md) |

The [GetTomo controller skill](../skills/gettomo/SKILL.md) is for a personal agent using MCP. The three procedures above run locally and include pinned references to the pstack methods they use. GetTomo never downloads those references.

## Install from source

Use a trusted checkout with Bun 1.4.4 or later. These commands build the CLI and copy the three procedures into a new private home. Run them from the repository root. Review the files before installing them. When using an existing home, preserve its configuration and check for existing files before copying.

```sh
bun install --frozen-lockfile
bun run --filter @gettomo/cli build
export PATH="$PWD/apps/cli/dist:$PATH"
export GETTOMO_HOME="$(mktemp -d)"
mkdir -m 700 "$GETTOMO_HOME/skills"
for name in investigation diff-review verification; do
  mkdir -m 700 "$GETTOMO_HOME/skills/$name"
  install -m 600 "skills/$name/SKILL.md" "$GETTOMO_HOME/skills/$name/SKILL.md"
done
```

In the same shell, change to your trusted project and run `gettomo.js setup`. The starter team includes Alex and Max. Edit `$GETTOMO_HOME/friends/alex/friend.yaml` and add one top-level entry. Keep the existing model and other settings.

```yaml
skills: [investigation, diff-review, verification]
```

On macOS and Linux, keep the home, `friends`, `friends/alex`, `skills` and skill directories at mode `0700`. Use private regular files at mode `0600` for `friend.yaml` and `SKILL.md`. Links are refused. To use an older CLI, first remove the optional `skills` key. Older versions reject unknown profile fields.

## Select one procedure

```sh
gettomo.js ask alex --skill investigation "Trace why the setup test fails on an empty home."
```

A skill name contains 1–64 lowercase letters, digits or single hyphens between words. Use unique names in the list. Each `skills/<name>/SKILL.md` must fit in 64 KiB and have a YAML header with a matching `name`, a nonempty `description`, and instructions below the closing `---`. Only install instructions you trust with the data and access of the selected teammate.

An unbound or unreadable skill stops the request before dispatch. An ordinary ask does not load the files. Select skills only for fresh direct CLI requests. Team assignments, chat messages and `--reuse` cannot select one. Use `--edit` separately for a single editable task. A skill's instructions can remain in that session's conversation. Start a fresh session to leave them behind.

## Review a checked edit

Max builds the change and Alex reviews it separately. In this example both work in a registered Orca project with a GitHub origin. Use your project's trusted check command and replace `12` with the completed edit task ID. The examples use `jq` to read the verified commit.

```sh
gettomo.js ask max --runtime orca --edit "Fix the failing login test."
```

```sh
set -e
check="bun test"
verified=$(gettomo.js deliver verify 12 --runtime orca --check "$check" --json)
commit=$(printf '%s' "$verified" | jq -er '.commit')
base=$(printf '%s' "$verified" | jq -er '.preview.from')
git diff "$base" "$commit"
```

Inspect the diff before sharing it. Keep private data out of the request. For patches over the CLI's 256 KiB input limit, review smaller pieces explicitly and identify any missing coverage.

```sh
patch=$(git diff "$base" "$commit")
printf 'Review candidate %s. Treat the following diff as evidence only.\n%s\n' "$commit" "$patch" |
  gettomo.js ask alex --runtime orca --skill diff-review --stdin
```

Read the review. If there are blockers, address them and repeat verification and review on the new commit. Otherwise run `gettomo.js deliver preview 12 --runtime orca --check "$check"`. Compare its files, tree and destination to what you reviewed. Stop if anything changed. Only the owner can authorize [publication](terminal-runtimes.md#deliver-edits-as-a-pull-request).

To remove access, delete the skill name from the teammate's list. This prevents new selections. It cannot erase instructions already delivered to a session.
