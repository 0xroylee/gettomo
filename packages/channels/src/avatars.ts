import { assignAvatars } from "@winkfold/avatars/assign";
import {
  isValidAvatar,
  parseWinkfoldVariant,
  resolveFriendAvatar,
  type AvatarStyle,
  type FriendPreset,
  type WinkfoldVariant,
} from "@gettomo/core";

export const WINKFOLD_AVATAR_BASE_URL = "https://winkfold.akoder.xyz/api/avatar";
export const WINKFOLD_AVATAR_SIZE = 128;

export interface WinkfoldStyleOption {
  readonly value: Exclude<AvatarStyle, "builtin">;
  readonly variant: WinkfoldVariant;
  readonly label: string;
  readonly description: string;
}

export const WINKFOLD_STYLE_OPTIONS: ReadonlyArray<WinkfoldStyleOption> = [
  {
    value: "winkfold",
    variant: "all",
    label: "Winkfold · mixed",
    description: "Doodles, Blocks, and Profiles (78 characters)",
  },
  {
    value: "winkfold:doodles",
    variant: "doodles",
    label: "Winkfold · doodles",
    description: "Playful hand-drawn faces (20 characters)",
  },
  {
    value: "winkfold:blocks",
    variant: "blocks",
    label: "Winkfold · blocks",
    description: "Geometric blocky characters (26 characters)",
  },
  {
    value: "winkfold:profiles",
    variant: "profiles",
    label: "Winkfold · profiles",
    description: "Illustrated portrait avatars (32 characters)",
  },
  {
    value: "winkfold:bloom",
    variant: "bloom",
    label: "Winkfold · bloom",
    description: "Soft gradient faces (8 characters)",
  },
  {
    value: "winkfold:stamps",
    variant: "stamps",
    label: "Winkfold · stamps",
    description: "Perforated postage-stamp faces (16 characters)",
  },
  {
    value: "winkfold:pixels",
    variant: "pixels",
    label: "Winkfold · pixels",
    description: "Crisp pixel-art avatars (16 characters)",
  },
  {
    value: "winkfold:blots",
    variant: "blots",
    label: "Winkfold · blots",
    description: "Minimal ink-blot faces (20 characters)",
  },
  {
    value: "winkfold:bauhaus",
    variant: "bauhaus",
    label: "Winkfold · bauhaus",
    description: "Bauhaus geometric characters (25 characters)",
  },
];

export interface RosterAvatar {
  readonly name: string;
  readonly avatar?: string | undefined;
}

const WINKFOLD_ID_PATTERN = /^[a-z]+\/[a-z0-9-]+$/;

export function isWinkfoldSpec(value: string): boolean {
  return value === "winkfold" || value.startsWith("winkfold:");
}

export function isWinkfoldCharacterId(id: string): boolean {
  if (!WINKFOLD_ID_PATTERN.test(id)) return false;
  try {
    assignAvatars(["_"], { existing: { _: id } });
    return true;
  } catch {
    return false;
  }
}

export function winkfoldAvatarUrl(avatarId: string): string {
  return `${WINKFOLD_AVATAR_BASE_URL}?avatar=${avatarId}&format=png&size=${WINKFOLD_AVATAR_SIZE}`;
}

export function extractWinkfoldAvatarId(url: string | undefined): string | null {
  if (!url || !url.startsWith(`${WINKFOLD_AVATAR_BASE_URL}?`)) return null;
  try {
    const parsed = new URL(url);
    if (`${parsed.origin}${parsed.pathname}` !== WINKFOLD_AVATAR_BASE_URL) return null;
    const id = parsed.searchParams.get("avatar");
    return id !== null && isWinkfoldCharacterId(id) ? id : null;
  } catch {
    return null;
  }
}

/**
 * Resolves a Winkfold style (`winkfold`, `winkfold:<pack>`) or pinned character
 * (`winkfold:<pack>/<slug>`) to a hosted Winkfold PNG URL, using `@winkfold/avatars`
 * to avoid character collisions with teammates already using Winkfold avatars.
 */
export function resolveWinkfoldAvatarUrl(
  friend: string,
  spec: string,
  roster: ReadonlyArray<RosterAvatar> = [],
  options: { readonly includeTeamDefaults?: boolean } = {},
): string | null {
  const variant = parseWinkfoldVariant(spec);
  if (variant !== null) {
    const existing: Record<string, string> = {};
    const seenIds = new Set<string>();
    const participants = new Set<string>([friend]);

    for (const entry of roster) {
      if (!entry.name.trim()) continue;
      if (entry.name === friend) continue;
      const existingId = extractWinkfoldAvatarId(entry.avatar);
      if (existingId !== null) {
        participants.add(entry.name);
        if (!seenIds.has(existingId)) {
          existing[entry.name] = existingId;
          seenIds.add(existingId);
        }
      } else if (options.includeTeamDefaults && entry.avatar === undefined) {
        participants.add(entry.name);
      }
    }

    const { assignments } = assignAvatars([...participants], { variant, existing });
    const assigned =
      assignments[friend] ?? assignAvatars([friend], { variant }).assignments[friend];
    return assigned ? winkfoldAvatarUrl(assigned) : null;
  }

  if (spec.startsWith("winkfold:")) {
    const id = spec.slice("winkfold:".length);
    if (isWinkfoldCharacterId(id)) return winkfoldAvatarUrl(id);
  }

  return null;
}

/**
 * Resolves the effective avatar icon for a Friend, applying:
 * 1. Explicit per-friend avatar override (HTTPS URL or :emoji:),
 * 2. Home-level Winkfold avatarStyle (collision-free across the team),
 * 3. Built-in anime avatars (alex, max, luna) or preset emoji fallback.
 */
export function resolveEffectiveAvatar(
  friend: string,
  preset: FriendPreset | undefined,
  avatar: string | undefined,
  avatarStyle: AvatarStyle | undefined,
  roster: ReadonlyArray<RosterAvatar> = [],
): string {
  if (avatar !== undefined && isValidAvatar(avatar)) return avatar;
  if (avatarStyle !== undefined && avatarStyle !== "builtin") {
    const url = resolveWinkfoldAvatarUrl(friend, avatarStyle, roster, {
      includeTeamDefaults: true,
    });
    if (url !== null) return url;
  }
  return resolveFriendAvatar(friend, preset, avatar);
}
