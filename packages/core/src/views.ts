import { Effect, Option } from "effect";
import { FriendsError } from "./errors.ts";
import {
  STARTER_COMMANDS,
  type Blocker,
  type GroupConfig,
  type InstantView,
  nameProblem,
} from "./model.ts";
import { AgentRuntime, FriendRegistry, HostEnv, Ledger } from "./ports.ts";

export const chatCommands = Effect.gen(function* () {
  const registry = yield* FriendRegistry;
  if (!registry.listCommands) return STARTER_COMMANDS;
  const entries = yield* registry.listCommands();
  return yield* Effect.forEach(entries, (entry) =>
    entry._tag === "Command"
      ? Effect.succeed(entry.command)
      : Effect.fail(
          new FriendsError({
            code: "blocked",
            message: "Unreadable commands.yaml. " + entry.problem,
          }),
        ),
  );
});

const roster = Effect.gen(function* () {
  const registry = yield* FriendRegistry;
  const friendEntries = yield* registry.listFriends();
  const groupEntries = yield* registry.listGroups();
  return {
    friends: friendEntries.flatMap((row) => (row._tag === "Readable" ? [row.friend] : [])),
    groups: groupEntries.flatMap((row) => (row._tag === "Readable" ? [row.group] : [])),
    unreadableFriends: friendEntries.flatMap((row) =>
      row._tag === "Unreadable" ? [row.name] : [],
    ),
    unreadableGroups: groupEntries.flatMap((row) => (row._tag === "Unreadable" ? [row.name] : [])),
  };
});

export const chatName = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

function badge(name: string, groups: readonly GroupConfig[], preset?: string) {
  const roles = groups
    .filter((g) => g.members.includes(name))
    .map((g) => "@" + g.name + (g.lead === name ? " lead" : ""));
  return roles.length
    ? roles.join(", ")
    : preset === "custom"
      ? "teammate"
      : (preset ?? "teammate");
}

export const chatRole = (name: string, target: string) =>
  Effect.map(roster, ({ friends, groups }) =>
    badge(
      name,
      target.startsWith("@") ? groups.filter((g) => "@" + g.name === target) : [],
      friends.find((f) => f.name === name)?.preset,
    ),
  );

function projectName(cwd: string | undefined): string | null {
  const path = cwd?.replace(/[/\\]+$/u, "");
  if (!path || /^[A-Za-z]:$/u.test(path)) return null;
  return (
    path
      .split(/[/\\]/u)
      .at(-1)
      ?.replace(/\p{Cc}/gu, "") || null
  );
}

export const renderInstantView = ({
  view,
  includeDetails,
  blockers = [],
  network,
}: {
  view: InstantView;
  includeDetails: boolean;
  blockers?: readonly Blocker[];
  network?: "slack" | "discord" | "telegram";
}) =>
  Effect.gen(function* () {
    if (view === "help") {
      const commands = yield* chatCommands;
      return [
        "GetTomo commands",
        ...commands
          .filter((c) => c.enabled)
          .map(
            (c) =>
              "/" +
              (network === "telegram" ? c.name.replaceAll("-", "_") : c.name) +
              (includeDetails ? " · " + c.description : ""),
          ),
      ].join("\n");
    }
    const { friends, groups } = yield* roster;
    const teammate = (name: string) =>
      chatName(name) +
      " (" +
      badge(name, groups, friends.find((f) => f.name === name)?.preset) +
      ")";
    if (view === "team") return ["Team", ...friends.map((f) => teammate(f.name))].join("\n");
    const entries = yield* (yield* Ledger).listTasks();
    const runtime = yield* AgentRuntime;
    const env = yield* HostEnv;
    const now = Date.parse(env.now());
    const project = view === "whats-going-on" && includeDetails ? projectName(env.cwd) : null;
    const sessions =
      view === "whats-going-on"
        ? Option.getOrElse(
            yield* runtime.discover().pipe(
              Effect.timeoutOption("60 millis"),
              Effect.catch(() => Effect.succeed(Option.none())),
            ),
            () => [],
          )
        : [];
    const lines = entries.toReversed().flatMap((entry) => {
      if (entry._tag === "UnreadableTask") return ["#" + entry.id + " unreadable"];
      const task = entry.task;
      if (nameProblem("friend", task.friend)) return ["#" + task.id + " unreadable"];
      const settled = task.status === "completed" || task.status === "failed";
      if (view === "whats-going-on" && settled) return [];
      if (view === "daily-review" && settled && now - Date.parse(task.updatedAt) >= 86400000)
        return [];
      const status =
        blockers.find((b) => b.task === task.id)?.kind ??
        (!settled ? sessions.find((s) => s.agentId === task.agentId)?.status : undefined) ??
        task.status;
      const snippet =
        includeDetails && view !== "tasks"
          ? (task.result ?? task.prompt)
              .trim()
              .split(/\r\n|[\r\n\u0085\u2028\u2029]/, 1)[0]
              ?.replace(/\p{Cc}/gu, "")
              .slice(0, 120)
          : "";
      return [
        "#" +
          task.id +
          " " +
          teammate(task.friend) +
          " · " +
          status +
          (snippet ? " · " + snippet : ""),
      ];
    });
    return [
      view === "tasks" ? "Tasks" : view === "daily-review" ? "Daily review" : "What's going on",
      ...(project ? ["Project: " + project] : []),
      ...lines.slice(0, 15),
      ...(lines.length ? [] : ["No matching tasks."]),
    ].join("\n");
  });

export const chatTargetPrefix = /^(@?[A-Za-z][A-Za-z0-9_-]*):(?!\/\/)\s*([\s\S]+)$/;
export function parseChatTargetPrefix(text: string) {
  const match = chatTargetPrefix.exec(text);
  return match?.[2]?.trim() ? match : null;
}

function targetDistance(input: string, name: string) {
  if (Math.abs(input.length - name.length) > 2) return 3;
  let row = Array.from({ length: name.length + 1 }, (_, index) => index);
  for (const [i, letter] of [...input].entries()) {
    const next = [i + 1];
    for (const [j, candidate] of [...name].entries()) {
      next.push(Math.min(next[j]! + 1, row[j + 1]! + 1, row[j]! + Number(letter !== candidate)));
    }
    if (Math.min(...next) > 2) return 3;
    row = next;
  }
  return row[name.length]!;
}

export const resolveChatTarget = (text: string, dm: string | null) =>
  Effect.map(roster, ({ friends, groups, unreadableFriends, unreadableGroups }) => {
    const prefix = parseChatTargetPrefix(text);
    const teams = groups.map((g) => "@" + g.name);
    const names = friends.map((f) => f.name);
    const choices =
      "Teams: " + (teams.join(", ") || "none") + " · Teammates: " + (names.join(", ") || "none");
    if (!prefix) {
      if (dm === null && (unreadableFriends.length || unreadableGroups.length))
        return {
          text: "Repair the unreadable Friend or team settings locally before routing this DM.",
        };
      const target =
        dm ??
        (teams.includes("@engineering")
          ? "@engineering"
          : teams.length === 1
            ? teams[0]
            : names.length === 1
              ? names[0]
              : undefined);
      return target
        ? { target, prompt: text }
        : { text: "Which teammate or team should handle this? " + choices };
    }
    const name = prefix[1]!.toLowerCase();
    const friend = name.replace(/^@/, "");
    const group = "@" + friend;
    if (name.startsWith("@") && unreadableGroups.includes(friend))
      return { text: "Team " + group + " is unreadable. Repair its settings locally." };
    if (name.startsWith("@") && teams.includes(group))
      return { target: group, prompt: prefix[2]!.trim() };
    if (unreadableFriends.includes(friend))
      return { text: "Friend " + friend + " is unreadable. Repair its settings locally." };
    if (names.includes(friend)) return { target: friend, prompt: prefix[2]!.trim() };
    if (unreadableGroups.includes(friend))
      return { text: "Team " + group + " is unreadable. Repair its settings locally." };
    if (teams.includes(group)) return { target: group, prompt: prefix[2]!.trim() };
    const hint = [...teams, ...names]
      .map((candidate) => {
        const plain = candidate.replace(/^@/, "");
        const distance =
          friend.length >= 3 && plain.includes(friend) ? 0 : targetDistance(friend, plain);
        return { candidate, distance };
      })
      .filter((item) => item.distance <= 2)
      .toSorted((a, b) => a.distance - b.distance)[0]?.candidate;
    return {
      text:
        'No teammate or team named "' +
        friend +
        '". ' +
        (hint ? "Did you mean " + hint + "? " : "") +
        choices,
    };
  });

/**
 * Bound-channel target resolution: `@prefix:` resolves strictly (reporting typos or unreadable
 * targets), bare `prefix:` overrides only when it matches an existing Friend or Team (blocking if
 * unreadable), and ordinary prose such as `TypeError: ...` falls back to `boundTarget`.
 */
export const resolveChannelTarget = (text: string, boundTarget: string) =>
  Effect.map(roster, ({ friends, groups, unreadableFriends, unreadableGroups }) => {
    const prefix = parseChatTargetPrefix(text);
    if (!prefix) return { target: boundTarget, prompt: text };
    const raw = prefix[1]!;
    const explicitAt = raw.startsWith("@");
    const friend = raw.toLowerCase().replace(/^@/, "");
    const group = "@" + friend;
    const teams = groups.map((g) => "@" + g.name);
    const names = friends.map((f) => f.name);
    if (explicitAt) {
      if (unreadableGroups.includes(friend))
        return { text: "Team " + group + " is unreadable. Repair its settings locally." };
      if (teams.includes(group)) return { target: group, prompt: prefix[2]!.trim() };
      if (unreadableFriends.includes(friend))
        return { text: "Friend " + friend + " is unreadable. Repair its settings locally." };
      if (names.includes(friend)) return { target: friend, prompt: prefix[2]!.trim() };
      const choices =
        "Teams: " + (teams.join(", ") || "none") + " · Teammates: " + (names.join(", ") || "none");
      const hint = [...teams, ...names]
        .map((candidate) => {
          const plain = candidate.replace(/^@/, "");
          const distance =
            friend.length >= 3 && plain.includes(friend) ? 0 : targetDistance(friend, plain);
          return { candidate, distance };
        })
        .filter((item) => item.distance <= 2)
        .toSorted((a, b) => a.distance - b.distance)[0]?.candidate;
      return {
        text:
          'No teammate or team named "' +
          friend +
          '". ' +
          (hint ? "Did you mean " + hint + "? " : "") +
          choices,
      };
    }
    if (unreadableFriends.includes(friend))
      return { text: "Friend " + friend + " is unreadable. Repair its settings locally." };
    if (names.includes(friend)) return { target: friend, prompt: prefix[2]!.trim() };
    if (unreadableGroups.includes(friend))
      return { text: "Team " + group + " is unreadable. Repair its settings locally." };
    if (teams.includes(group)) return { target: group, prompt: prefix[2]!.trim() };
    return { target: boundTarget, prompt: text };
  });
