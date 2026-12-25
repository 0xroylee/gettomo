import { describe, expect, test } from "bun:test";
import { BUILTIN_FRIEND_AVATARS, isValidAvatar, winkfoldVariants } from "@gettomo/core";
import {
  WINKFOLD_AVATAR_BASE_URL,
  WINKFOLD_AVATAR_SIZE,
  extractWinkfoldAvatarId,
  isWinkfoldCharacterId,
  resolveEffectiveAvatar,
  resolveWinkfoldAvatarUrl,
  winkfoldAvatarUrl,
} from "../src/index.ts";

describe("Winkfold avatars", () => {
  test.each(["winkfold", "winkfold:all", ...winkfoldVariants.map((pack) => `winkfold:${pack}`)])(
    "resolves %s to a valid hosted Winkfold PNG URL",
    (spec) => {
      const url = resolveWinkfoldAvatarUrl("nova", spec);
      expect(url).not.toBeNull();
      expect(isValidAvatar(url!)).toBe(true);
      expect(url).toStartWith(`${WINKFOLD_AVATAR_BASE_URL}?avatar=`);
      expect(url).toEndWith(`&format=png&size=${WINKFOLD_AVATAR_SIZE}`);
      const id = extractWinkfoldAvatarId(url!);
      expect(id).not.toBeNull();
      if (spec !== "winkfold" && spec !== "winkfold:all") {
        expect(id!).toStartWith(spec.slice("winkfold:".length) + "/");
      }
    },
  );

  test("resolves pinned character IDs and rejects unknown packs or characters", () => {
    expect(isWinkfoldCharacterId("doodles/winking")).toBe(true);
    expect(isWinkfoldCharacterId("bauhaus/nova")).toBe(true);
    expect(isWinkfoldCharacterId("doodles/not-real")).toBe(false);
    expect(isWinkfoldCharacterId("nope/winking")).toBe(false);

    expect(resolveWinkfoldAvatarUrl("max", "winkfold:doodles/winking")).toBe(
      winkfoldAvatarUrl("doodles/winking"),
    );
    expect(resolveWinkfoldAvatarUrl("max", "winkfold:unknown")).toBeNull();
    expect(resolveWinkfoldAvatarUrl("max", "winkfold:doodles/not-real")).toBeNull();
    expect(resolveWinkfoldAvatarUrl("max", "https://example.com/max.png")).toBeNull();
  });

  test("assigns collision-free faces across a full pack and falls back gracefully on exhaustion", () => {
    // Bloom has 8 characters: 8 sequential teammates must get 8 distinct characters.
    const roster: Array<{ name: string; avatar?: string }> = [];
    const assignedIds = new Set<string>();
    for (let i = 1; i <= 8; i++) {
      const name = `friend-${i}`;
      const url = resolveWinkfoldAvatarUrl(name, "winkfold:bloom", roster);
      expect(url).not.toBeNull();
      const id = extractWinkfoldAvatarId(url!);
      expect(id).not.toBeNull();
      expect(assignedIds.has(id!)).toBe(false);
      assignedIds.add(id!);
      roster.push({ name, avatar: url! });
    }
    expect(assignedIds.size).toBe(8);

    // 9th friend exceeds the 8-character Bloom pool but still receives a valid Winkfold PNG URL.
    const overflow = resolveWinkfoldAvatarUrl("friend-9", "winkfold:bloom", roster);
    expect(overflow).not.toBeNull();
    expect(isValidAvatar(overflow!)).toBe(true);
    expect(extractWinkfoldAvatarId(overflow!)).toStartWith("bloom/");
  });

  test("ignores non-Winkfold teammates when assigning an individual friend and tolerates duplicates", () => {
    const duplicate = winkfoldAvatarUrl("doodles/winking");
    const roster = [
      { name: "alex" },
      { name: "max", avatar: ":rocket:" },
      { name: "a", avatar: duplicate },
      { name: "b", avatar: duplicate },
    ];
    const url = resolveWinkfoldAvatarUrl("nova", "winkfold:doodles", roster);
    expect(url).not.toBeNull();
    expect(url).not.toBe(duplicate);
  });

  test("applies effective avatar priority: explicit override > team avatarStyle > built-in / emoji", () => {
    const roster = [{ name: "alex" }, { name: "max" }, { name: "nova", avatar: ":rocket:" }];

    // Default (builtin): alex/max keep anime avatars, custom friends use preset emoji, overrides win.
    expect(resolveEffectiveAvatar("alex", "manager", undefined, undefined, roster)).toBe(
      BUILTIN_FRIEND_AVATARS.alex,
    );
    expect(resolveEffectiveAvatar("alex", "manager", undefined, "builtin", roster)).toBe(
      BUILTIN_FRIEND_AVATARS.alex,
    );
    expect(resolveEffectiveAvatar("nova", "engineer", ":rocket:", "builtin", roster)).toBe(
      ":rocket:",
    );
    expect(resolveEffectiveAvatar("zara", "engineer", undefined, "builtin", roster)).toBe(
      ":hammer_and_wrench:",
    );

    // Team-wide Winkfold style switches friends without explicit overrides, collision-free,
    // while keeping explicit per-friend overrides intact.
    const alexWinkfold = resolveEffectiveAvatar(
      "alex",
      "manager",
      undefined,
      "winkfold:doodles",
      roster,
    );
    const maxWinkfold = resolveEffectiveAvatar(
      "max",
      "engineer",
      undefined,
      "winkfold:doodles",
      roster,
    );
    expect(extractWinkfoldAvatarId(alexWinkfold)).toStartWith("doodles/");
    expect(extractWinkfoldAvatarId(maxWinkfold)).toStartWith("doodles/");
    expect(alexWinkfold).not.toBe(maxWinkfold);
    expect(resolveEffectiveAvatar("nova", "engineer", ":rocket:", "winkfold:doodles", roster)).toBe(
      ":rocket:",
    );
  });
});
