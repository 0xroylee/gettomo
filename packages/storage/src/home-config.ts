import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  FriendsError,
  isAvatarStyle,
  isPaseoEndpoint,
  isStoredRuntimeName,
  retiredRuntime,
  orcaRemoved,
  isValidHerdrSession,
  paseoCodexEditMode,
  runtimeName,
  type HomeConfig,
  type PaseoEditModes,
} from "@gettomo/core";
import { PRIVATE_DIR_MODE, writePrivateFileAtomic } from "@gettomo/platform";
import { Effect } from "effect";

import { rejectDuplicateKeys } from "./yaml-guard.ts";

const header =
  "# GetTomo home defaults. Flags and GETTOMO_* environment variables override these values.\n";
export const homeConfigPath = (home: string): string => join(home, "config.yaml");

function isEditModes(value: unknown): value is PaseoEditModes {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length > 0 &&
    entries.every(
      ([provider, mode]) =>
        /^[a-zA-Z][a-zA-Z0-9_.-]*$/.test(provider) &&
        !Object.hasOwn(Object.prototype, provider) &&
        typeof mode === "string" &&
        /^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(mode),
    )
  );
}

function validate(data: unknown): HomeConfig {
  if (
    typeof data !== "object" ||
    data === null ||
    Array.isArray(data) ||
    Object.keys(data).some(
      (key) =>
        ![
          "promptContextChars",
          "runtime",
          "paseoUrl",
          "herdrSession",
          "avatarStyle",
          "paseoCodexEditMode",
          "paseoEditModes",
        ].includes(key),
    )
  ) {
    throw new Error("Expected home defaults");
  }
  const {
    runtime,
    paseoUrl,
    herdrSession,
    avatarStyle,
    paseoCodexEditMode: mode,
    paseoEditModes,
    promptContextChars,
  } = data as Record<string, unknown>;
  if (
    promptContextChars !== undefined &&
    (typeof promptContextChars !== "number" ||
      !Number.isSafeInteger(promptContextChars) ||
      promptContextChars < 1)
  )
    throw new Error("Invalid prompt context budget");
  if (
    paseoEditModes !== undefined &&
    (runtime !== runtimeName.paseo ||
      !isEditModes(paseoEditModes) ||
      (mode !== undefined && Object.hasOwn(paseoEditModes, "codex")))
  )
    throw new Error("Invalid Paseo edit modes");
  const editMode = Object.values(paseoCodexEditMode).find((value) => value === mode);
  if (mode !== undefined && (runtime !== runtimeName.paseo || !editMode))
    throw new Error("Invalid Paseo Codex edit mode");
  if (typeof runtime !== "string" || !isStoredRuntimeName(runtime))
    throw new Error("Invalid runtime");
  if (
    paseoUrl !== undefined &&
    (runtime !== runtimeName.paseo ||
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
    ...(promptContextChars !== undefined ? { promptContextChars } : {}),
    ...(editMode !== undefined ? { paseoCodexEditMode: editMode } : {}),
    ...(paseoEditModes !== undefined ? { paseoEditModes } : {}),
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
    rejectDuplicateKeys(source, "paseoEditModes");
    const config = validate(Bun.YAML.parse(source));
    if (
      (config.paseoCodexEditMode || config.paseoEditModes) &&
      (stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o600)
    )
      throw new Error("Expected private edit settings");
    return config;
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
      if (runtime === retiredRuntime.orca)
        throw new FriendsError({ code: "usage", message: orcaRemoved });
      const path = homeConfigPath(home);
      const data = {
        runtime,
        ...(config.promptContextChars !== undefined
          ? { promptContextChars: config.promptContextChars }
          : {}),
        ...(runtime === runtimeName.paseo && config.paseoEditModes !== undefined
          ? { paseoEditModes: config.paseoEditModes }
          : {}),
        ...(runtime === runtimeName.paseo && config.paseoCodexEditMode !== undefined
          ? { paseoCodexEditMode: config.paseoCodexEditMode }
          : {}),
        ...(runtime === runtimeName.paseo && paseoUrl !== undefined ? { paseoUrl } : {}),
        ...(runtime === "herdr" && herdrSession !== undefined ? { herdrSession } : {}),
        ...(avatarStyle !== undefined && avatarStyle !== "builtin" ? { avatarStyle } : {}),
      };
      mkdirSync(home, { recursive: true, mode: PRIVATE_DIR_MODE });
      const raw = Bun.YAML.stringify(validate(data), null, 2);
      const body = raw.endsWith("\n") ? raw : raw + "\n";
      writePrivateFileAtomic(path, header + body);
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
