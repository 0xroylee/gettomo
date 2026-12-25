import { randomUUID } from "node:crypto";
import {
  closeSync,
  openSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  FriendsError,
  isAvatarStyle,
  isPaseoEndpoint,
  isRuntimeName,
  isValidHerdrSession,
  type HomeConfig,
} from "@gettomo/core";
import { Effect } from "effect";

import { rejectDuplicateKeys } from "./yaml-guard.ts";

export const PRIVATE_DIR_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

const header =
  "# GetTomo home defaults. Flags and GETTOMO_* environment variables override these values.\n";
export const homeConfigPath = (home: string): string => join(home, "config.yaml");

function validate(data: unknown): HomeConfig {
  if (
    typeof data !== "object" ||
    data === null ||
    Array.isArray(data) ||
    Object.keys(data).some(
      (key) => !["runtime", "paseoUrl", "herdrSession", "avatarStyle"].includes(key),
    )
  ) {
    throw new Error("Expected home defaults");
  }
  const { runtime, paseoUrl, herdrSession, avatarStyle } = data as Record<string, unknown>;
  if (typeof runtime !== "string" || !isRuntimeName(runtime)) throw new Error("Invalid runtime");
  if (
    paseoUrl !== undefined &&
    (runtime !== "paseo" ||
      typeof paseoUrl !== "string" ||
      !isPaseoEndpoint(new URL(paseoUrl)) ||
      /[?#]/.test(paseoUrl))
  ) {
    throw new Error("Invalid Paseo URL");
  }
  if (
    herdrSession !== undefined &&
    (runtime !== "herdr" || typeof herdrSession !== "string" || !isValidHerdrSession(herdrSession))
  ) {
    throw new Error("Invalid Herdr session");
  }
  if (
    avatarStyle !== undefined &&
    (typeof avatarStyle !== "string" || !isAvatarStyle(avatarStyle))
  ) {
    throw new Error("Invalid avatar style");
  }
  return {
    runtime,
    ...(paseoUrl !== undefined ? { paseoUrl } : {}),
    ...(herdrSession !== undefined ? { herdrSession } : {}),
    ...(avatarStyle !== undefined ? { avatarStyle } : {}),
  };
}

export function readHomeConfigSync(home: string): HomeConfig | null {
  const path = homeConfigPath(home);
  try {
    const stat = lstatSync(path, { bigint: false, throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile()) throw new Error("Expected a regular file");
    const source = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
    rejectDuplicateKeys(source);
    return validate(Bun.YAML.parse(source));
  } catch {
    throw new FriendsError({ code: "blocked", message: "Unreadable home config: " + path });
  }
}

export const readHomeConfig = (home: string): Effect.Effect<HomeConfig | null, FriendsError> =>
  Effect.try({ try: () => readHomeConfigSync(home), catch: (error) => error as FriendsError });

export const writeHomeConfig = (
  home: string,
  config: HomeConfig,
): Effect.Effect<string, FriendsError> =>
  Effect.try({
    try: () => {
      readHomeConfigSync(home);
      const { runtime, paseoUrl, herdrSession, avatarStyle } = config;
      const path = homeConfigPath(home);
      const temp = join(home, ".config-" + randomUUID());
      const data = {
        runtime,
        ...(runtime === "paseo" && paseoUrl !== undefined ? { paseoUrl } : {}),
        ...(runtime === "herdr" && herdrSession !== undefined ? { herdrSession } : {}),
        ...(avatarStyle !== undefined && avatarStyle !== "builtin" ? { avatarStyle } : {}),
      };
      mkdirSync(home, { recursive: true, mode: PRIVATE_DIR_MODE });
      let created = false;
      try {
        const raw = Bun.YAML.stringify(validate(data), null, 2);
        const body = raw.endsWith("\n") ? raw : raw + "\n";
        // Open exclusively so cleanup cannot remove a file owned by another writer.
        const fd = openSync(temp, "wx", PRIVATE_FILE_MODE);
        created = true;
        try {
          writeFileSync(fd, header + body);
        } finally {
          closeSync(fd);
        }
        renameSync(temp, path);
        created = false;
      } finally {
        if (created) unlinkSync(temp);
      }
      return path;
    },
    catch: (error) =>
      error instanceof FriendsError
        ? error
        : new FriendsError({
            code: "storage",
            message: "Cannot write home config: " + homeConfigPath(home),
          }),
  });
