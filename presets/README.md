# Presets

`gettomo create --preset <id>` initializes a teammate profile from a preset role. The presets live in `packages/core/src/presets.ts`, so core and every adapter share them:

| Preset     | Role                                                                 |
| ---------- | -------------------------------------------------------------------- |
| `manager`  | Team leader role: splits requests, assigns teammates, and summarizes |
| `engineer` | Hands-on teammate role: investigates and fixes codebase problems     |

The preset's role is copied into the teammate's `ROLE.md`, which you can edit freely. Use `--role <text>` or `--role-file <path>` for a custom role.
