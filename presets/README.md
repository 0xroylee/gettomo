# Presets

`friends create --preset <id>` starts a friend from a preset role. The presets are defined in `packages/core/src/presets.ts`, so core and every adapter share them:

| Preset     | Role                                                        |
| ---------- | ----------------------------------------------------------- |
| `manager`  | Coordinates a group: splits requests and assigns them       |
| `engineer` | Investigates and fixes problems in the current codebase     |

The preset's role is copied into the friend's `ROLE.md`, which you can edit freely. Use `--role <text>` or `--role-file <path>` for a custom role.
