import { Effect } from "effect";
import { failWith } from "./errors.ts";
import { isGroupTarget, nameProblem } from "./model.ts";
import { FriendRegistry } from "./ports.ts";

export const parseTarget = (text: string) => {
  const kind = isGroupTarget(text) ? "group" : "friend";
  const name = kind === "group" ? text.slice(1) : text;
  return { kind, name, problem: nameProblem(kind, name) } as const;
};

export const readTarget = (text: string, errorCode: "usage" | "invalid" = "invalid") =>
  Effect.gen(function* () {
    const { kind, name, problem } = parseTarget(text);
    if (problem) return yield* failWith(errorCode, problem);
    const registry = yield* FriendRegistry;
    if (kind === "group") return { kind, group: yield* registry.readGroup(name) } as const;
    return { kind, friend: yield* registry.readFriend(name) } as const;
  });

export const roster = Effect.gen(function* () {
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

const resolveText = (text: string, fallback: string | null, bound: boolean) =>
  Effect.map(roster, ({ friends, groups, unreadableFriends, unreadableGroups }) => {
    const prefix = parseChatTargetPrefix(text);
    const teams = groups.map((g) => "@" + g.name);
    const names = friends.map((f) => f.name);
    const choices =
      "Teams: " + (teams.join(", ") || "none") + " · Teammates: " + (names.join(", ") || "none");
    if (!prefix) {
      if (fallback === null && (unreadableFriends.length || unreadableGroups.length))
        return {
          text: "Repair the unreadable Friend or team settings locally before routing this DM.",
        };
      const target =
        fallback ??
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
    if (bound && !name.startsWith("@")) return { target: fallback!, prompt: text };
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

export const resolveChatTarget = (text: string, dm: string | null) => resolveText(text, dm, false);

export const resolveChannelTarget = (text: string, boundTarget: string) =>
  resolveText(text, boundTarget, true);
