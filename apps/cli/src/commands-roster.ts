import { editProfileFile } from "@gettomo/storage";
import { resolveEffectiveAvatar } from "@gettomo/channels";
import { FriendRegistry, Friends, FriendsError, Notes } from "@gettomo/core";
import { Effect } from "effect";
import { UsageError } from "./args.ts";
import { resolveAvatarValue } from "./avatar.ts";
import { formatFriends, formatGroups, formatModels, shellQuote } from "./format.ts";
import { inline as inlineText } from "./theme.ts";
import { NAME } from "./help.ts";
import { type Command, dataHome, exactly, positiveId, readRoleFile } from "./cli-context.ts";

const where = (project: { label: string }) => `Project ${project.label}`;

const memoryAction = { compact: "compact" } as const;

export const rosterCommands: Record<string, Command> = {
  init: {
    flags: {},
    help: "init",
    run: (parsed, _io, exec) => {
      exactly(parsed, 0, "init");
      return exec(Friends.initHome).pipe(
        Effect.map((result) => ({
          data: result,
          text: `Data directory: ${result.home}\nTask database: ${result.ledger}\n${
            result.created.length === 0 ? "Already initialized.\n" : "Initialized.\n"
          }`,
        })),
      );
    },
  },
  models: {
    flags: { values: ["provider"], booleans: ["all"] },
    help: "models",
    run: (parsed, _io, exec, _reset, themes) => {
      exactly(parsed, 0, "models [--provider <id>] [--all]");
      const all = parsed.booleans.has("all");
      return exec(Friends.listModels(parsed.values.get("provider"))).pipe(
        Effect.map((providers) => ({
          data: all ? providers : providers.filter(Friends.isUsable),
          text: formatModels(providers, all, themes.stdout),
        })),
      );
    },
  },
  create: {
    flags: { values: ["preset", "role", "role-file", "model", "description", "avatar"] },
    help: "create",
    run: (parsed, io, exec) => {
      const [friend] = exactly(parsed, 1, "create <name> --model <provider/model> --preset <id>");
      const model = parsed.values.get("model");
      if (model === undefined) throw new UsageError("--model <provider/model> is required");
      const roleFile = parsed.values.get("role-file");
      if (roleFile !== undefined && parsed.values.has("role")) {
        throw new UsageError("use either --role or --role-file, not both");
      }
      const role = roleFile !== undefined ? readRoleFile(io, roleFile) : parsed.values.get("role");
      const rawAvatar = parsed.values.get("avatar");
      return exec(
        Effect.gen(function* () {
          const avatar =
            rawAvatar !== undefined
              ? yield* resolveAvatarValue(friend as string, rawAvatar)
              : undefined;
          return yield* Friends.createFriend({
            name: friend as string,
            model,
            preset: parsed.values.get("preset"),
            role,
            description: parsed.values.get("description"),
            avatar,
          });
        }),
      ).pipe(
        Effect.map(({ profile, paths }) => ({
          data: { friend: profile, paths },
          text: `Created ${profile.name} (${profile.preset}, ${profile.model}).\nFiles: ${paths.dir}\n`,
        })),
      );
    },
  },
  list: {
    flags: {},
    help: "list",
    run: (parsed, _io, exec, _reset, themes) => {
      exactly(parsed, 0, "list");
      return exec(Friends.listFriends).pipe(
        Effect.map((entries) => ({ data: entries, text: formatFriends(entries, themes.stdout) })),
      );
    },
  },
  show: {
    flags: {},
    help: "show",
    run: (parsed, _io, exec) => {
      const [friend] = exactly(parsed, 1, "show <name>");
      return exec(
        Effect.gen(function* () {
          const shown = yield* Friends.showFriend(friend as string);
          const homeConfig = yield* FriendRegistry.use((reg) =>
            reg.readHomeConfig ? reg.readHomeConfig() : Effect.succeed(null),
          ).pipe(Effect.orElseSucceed(() => null));
          const teamAvatar =
            shown.profile.avatar === undefined &&
            homeConfig?.avatarStyle &&
            homeConfig.avatarStyle !== "builtin"
              ? {
                  style: homeConfig.avatarStyle,
                  url: resolveEffectiveAvatar(
                    shown.profile.name,
                    shown.profile.preset,
                    undefined,
                    homeConfig.avatarStyle,
                    (yield* Friends.listFriends).flatMap((entry) =>
                      entry._tag === "Readable" ? [entry.friend] : [],
                    ),
                  ),
                }
              : null;
          return { ...shown, teamAvatar };
        }),
      ).pipe(
        Effect.map(({ profile, paths, sessions, teamAvatar }) => {
          const { role, memory, ...config } = profile;
          const entries = memory.split("\n").filter((line) => line.startsWith("- ")).length;
          return {
            data: { friend: config, role, memoryEntries: entries, paths, sessions },
            text: [
              `${config.name}`,
              `  Preset:      ${config.preset}`,
              `  Model:       ${config.model} (new sessions)`,
              `  Description: ${config.description || "-"}`,
              ...(config.avatar !== undefined
                ? [`  Avatar:      ${config.avatar}`]
                : teamAvatar !== null
                  ? [`  Avatar:      ${teamAvatar.url} (${teamAvatar.style})`]
                  : []),
              `  Created:     ${config.createdAt}`,
              `  Files:       ${paths.dir}`,
              `  Memory:      ${entries} entr${entries === 1 ? "y" : "ies"}`,
              `  Sessions:    ${sessions === null ? "unknown (task database unavailable)" : sessions.length}`,
              "",
              role.trimEnd(),
              "",
            ].join("\n"),
          };
        }),
      );
    },
  },
  edit: {
    flags: { values: ["file", "role", "role-file"] },
    help: "edit",
    run: (parsed, io, exec) => {
      const [friend] = exactly(parsed, 1, "edit <name> [--file role|memory|config]");
      const roleFile = parsed.values.get("role-file");
      const inline = parsed.values.get("role");
      if (roleFile !== undefined && inline !== undefined) {
        throw new UsageError("use either --role or --role-file, not both");
      }
      if (roleFile !== undefined || inline !== undefined) {
        if (parsed.values.has("file")) throw new UsageError("--file opens an editor; drop --role");
        const role = roleFile !== undefined ? readRoleFile(io, roleFile) : (inline as string);
        return exec(Friends.replaceRole(friend as string, role)).pipe(
          Effect.map((paths) => ({
            data: { friend, role: paths.role },
            text: `Updated the role of ${friend}. It applies to new sessions.\n`,
          })),
        );
      }
      const which = parsed.values.get("file") ?? "role";
      if (which !== "role" && which !== "memory" && which !== "config") {
        throw new UsageError("--file must be role, memory or config");
      }
      const editor = io.env["VISUAL"] || io.env["EDITOR"];
      return exec(Friends.editablePaths(friend as string)).pipe(
        Effect.flatMap(({ paths }) => {
          const path =
            which === "role" ? paths.role : which === "memory" ? paths.memory : paths.config;
          if (!editor || io.openEditor === undefined) {
            return Effect.fail(
              new FriendsError({
                code: "usage",
                message: `no editor: set $EDITOR, or pass --role/--role-file. File: ${path}`,
              }),
            );
          }
          const open = io.openEditor;
          return Effect.tryPromise({
            try: () =>
              which === "config" || which === "memory"
                ? editProfileFile(paths.dir, () => open(editor, path))
                : open(editor, path),
            catch: (error) =>
              new FriendsError({
                code: "failed",
                message: `cannot run ${editor}: ${String(error)}`,
              }),
          }).pipe(
            Effect.flatMap((status) =>
              status === 0
                ? exec(Friends.showFriend(friend as string)).pipe(
                    Effect.map(() => ({ data: { friend, path }, text: `Saved ${path}.\n` })),
                  )
                : Effect.fail(
                    new FriendsError({
                      code: "failed",
                      message: `${editor} exited with ${status}`,
                    }),
                  ),
            ),
          );
        }),
      );
    },
  },
  set: {
    flags: {},
    help: "set",
    run: (parsed, _io, exec) => {
      const [friend, key, value] = exactly(parsed, 3, "set <name> <key> <value>");
      return exec(
        Effect.gen(function* () {
          const nextValue =
            key === "avatar" && value !== "off"
              ? yield* resolveAvatarValue(friend as string, value as string)
              : (value as string);
          return yield* Friends.setFriend(friend as string, key as string, nextValue);
        }),
      ).pipe(
        Effect.map((change) => ({
          data: { friend, ...change },
          text: `${friend}: ${change.key} = ${change.value}${
            change.key === "model" ? " (new sessions only; existing sessions keep their model)" : ""
          }\n`,
        })),
      );
    },
  },
  remember: {
    flags: {},
    help: "remember",
    run: (parsed, _io, exec) => {
      const [friend, ...words] = parsed.positionals;
      if (friend === undefined || words.length === 0) {
        throw new UsageError(`usage: ${NAME} remember <name> <text>`);
      }
      return exec(Friends.remember(friend, words.join(" "))).pipe(
        Effect.map((result) => ({
          data: result,
          text: `${friend} will remember: ${result.entry}\n`,
        })),
      );
    },
  },
  memory: {
    flags: { values: ["before", "approve"], booleans: ["dry-run"] },
    help: "memory",
    run: (parsed, io, exec) => {
      const [action, name] = parsed.positionals;
      const before = parsed.values.get("before") ?? null;
      const approval = parsed.values.get("approve");
      const dryRun = parsed.booleans.has("dry-run");
      if (
        action === memoryAction.compact &&
        name !== undefined &&
        parsed.positionals.length === 2
      ) {
        if (dryRun && approval !== undefined)
          throw new UsageError("Use --dry-run or --approve separately");
        const directory = dataHome(parsed, io);
        if (inlineText(directory) !== directory)
          throw new UsageError("Cannot display the data directory safely in an approval command.");
        return exec(Friends.compactMemory(name, before, approval)).pipe(
          Effect.map(({ home, ...result }) => {
            const { removals, approvalCode, applied } = result;
            const cutoff = before === null ? "" : ` --before ${before}`;
            const command =
              approvalCode === null
                ? null
                : `${NAME} memory compact ${name}${cutoff} --home ${shellQuote(home)} --approve ${approvalCode}`;
            const lines = removals.map(
              ({ line, entry, reason }) => `  Line ${line} (${reason}): ${JSON.stringify(entry)}`,
            );
            return {
              data: { ...result, command },
              text:
                [
                  removals.length === 0
                    ? `No memory entries to remove for ${name}.`
                    : `${applied ? "Removed" : "Would remove"} ${removals.length} memory ${removals.length === 1 ? "entry" : "entries"} for ${name}:`,
                  ...lines,
                  ...(command ? [`To apply: ${command}`] : []),
                ].join("\n") + "\n",
            };
          }),
        );
      }
      if (before !== null || approval !== undefined || dryRun)
        throw new UsageError(
          `usage: ${NAME} memory compact <name> [--before YYYY-MM-DD] [--dry-run | --approve <code>]`,
        );
      const [friend] = exactly(parsed, 1, "memory <name>");
      return exec(Friends.readMemory(friend as string)).pipe(
        Effect.map((result) => ({
          data: result,
          text:
            result.entries.length === 0
              ? `${friend} has no memory entries.\n`
              : `${result.entries.map((e) => `- ${e}`).join("\n")}\n`,
        })),
      );
    },
  },
  group: {
    flags: { values: ["lead", "members"] },
    help: "group",
    run: (parsed, _io, exec, _reset, themes) => {
      const [sub, groupName, ...extra] = parsed.positionals;
      if (sub === "list" && groupName === undefined) {
        return exec(Friends.listGroups).pipe(
          Effect.map((entries) => ({ data: entries, text: formatGroups(entries, themes.stdout) })),
        );
      }
      if (sub === "show" && groupName !== undefined && extra.length === 0) {
        return exec(Friends.showGroup(groupName)).pipe(
          Effect.map(({ group, path }) => ({
            data: { group, path },
            text: `@${group.name}\n  Leader:  ${group.lead}\n  Members: ${group.members.join(", ")}\n  File:    ${path}\n`,
          })),
        );
      }
      if (sub === "create" && groupName !== undefined && extra.length === 0) {
        const lead = parsed.values.get("lead");
        const members = parsed.values.get("members");
        if (lead === undefined || members === undefined) {
          throw new UsageError("group create needs --lead <teammate> and --members <a,b,...>");
        }
        return exec(
          Friends.createGroup({
            name: groupName,
            lead,
            members: members
              .split(",")
              .map((m) => m.trim())
              .filter((m) => m !== ""),
          }),
        ).pipe(
          Effect.map(({ group, path }) => ({
            data: { group, path },
            text: `Created @${group.name}: leader ${group.lead}, members ${group.members.join(", ")}.\nFile: ${path}\n`,
          })),
        );
      }
      throw new UsageError(`usage: ${NAME} group create|list|show ...`);
    },
  },
  notes: {
    flags: {},
    help: "notes",
    run: (parsed, _io, exec) => {
      const [sub, first, ...rest] = parsed.positionals;
      const noteText = (words: readonly string[]) => {
        const text = words.join(" ");
        if (!text.trim()) throw new UsageError(`usage: ${NAME} notes ${sub} ... "<text>"`);
        return text;
      };
      switch (sub) {
        case "list":
        case undefined:
          if (first !== undefined) throw new UsageError(`usage: ${NAME} notes list`);
          return exec(Notes.listNotes).pipe(
            Effect.map((data) => ({
              exitCode: data.entries.some((e) => e._tag === "UnreadableNote") ? 4 : 0,
              data,
              text:
                `${where(data.project)}\n` +
                (data.entries.length === 0
                  ? "No notes. Add one with 'gettomo notes add \"<text>\"'.\n"
                  : data.entries
                      .map((e) =>
                        e._tag === "Note"
                          ? `#${e.note.id}  ${e.note.text.replace(/\s+/g, " ")}`
                          : `#${e.id}  unreadable (${e.problem}); kept. Restore the database or remove this note with notes remove.`,
                      )
                      .join("\n") + "\n"),
            })),
          );
        case "add":
          return exec(Notes.addNote(noteText([first ?? "", ...rest].filter(Boolean)))).pipe(
            Effect.map((data) => ({
              data,
              text: `Added note #${data.note.id} to ${where(data.project).toLowerCase()}. New sessions in this project receive it as context.\n`,
            })),
          );
        case "show": {
          if (rest.length) throw new UsageError(`usage: ${NAME} notes show <id>`);
          return exec(Notes.showNote(positiveId(first, "<id>"))).pipe(
            Effect.map((data) => ({ data, text: `#${data.note.id}  ${data.note.text}\n` })),
          );
        }
        case "update":
          return exec(Notes.updateNote(positiveId(first, "<id>"), noteText(rest))).pipe(
            Effect.map((data) => ({ data, text: `Updated note #${data.note.id}.\n` })),
          );
        case "remove": {
          if (rest.length) throw new UsageError(`usage: ${NAME} notes remove <id>`);
          return exec(Notes.removeNote(positiveId(first, "<id>"))).pipe(
            Effect.map((data) => ({ data, text: `Removed note #${data.removed}.\n` })),
          );
        }
        default:
          throw new UsageError(`usage: ${NAME} notes list|add|show|update|remove ...`);
      }
    },
  },
};
