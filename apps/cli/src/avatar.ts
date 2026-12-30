import {
  extractWinkfoldAvatarId,
  winkfoldAvatarUrl,
  isWinkfoldSpec,
  resolveWinkfoldAvatarUrl,
} from "@gettomo/channels";
import {
  avatarChoice,
  parseWinkfoldVariant,
  AVATAR_REQUIREMENT,
  failWith,
  Friends,
} from "@gettomo/core";
import { Effect } from "effect";

const { doodles, blocks, profiles } = avatarChoice.winkfold;
const mixedPacks = new Set([doodles, blocks, profiles].map(parseWinkfoldVariant));

function savedCharacter(value: string, saved: string | undefined, occupied: Set<string | null>) {
  const variant = value && parseWinkfoldVariant(value);
  const id = extractWinkfoldAvatarId(saved);
  if (!id || !variant || occupied.has(id)) return;
  const pack = parseWinkfoldVariant("winkfold:" + id.split("/")[0]);
  if (pack && (variant === "all" ? mixedPacks.has(pack) : pack === variant))
    return winkfoldAvatarUrl(id);
  return;
}

export const resolveAvatar = (friend: string, value: string) =>
  Effect.gen(function* () {
    if (!isWinkfoldSpec(value)) return { value, keepAvatar: undefined };
    const entries = yield* Friends.listFriends;
    const roster = entries.flatMap((entry) => (entry._tag === "Readable" ? [entry.friend] : []));
    const resolved = resolveWinkfoldAvatarUrl(friend, value, roster);
    if (resolved === null) return yield* failWith("invalid", AVATAR_REQUIREMENT);
    const occupied = new Set(
      roster
        .filter((entry) => entry.name !== friend)
        .map((entry) => extractWinkfoldAvatarId(entry.avatar)),
    );
    return {
      value: resolved,
      keepAvatar: (saved: string | undefined) => savedCharacter(value, saved, occupied),
    };
  });

export const resolveAvatarValue = (friend: string, value: string) =>
  Effect.map(resolveAvatar(friend, value), (choice) => choice.value);
