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
  isPaseoEndpoint,
  isRuntimeName,
  isValidHerdrSession,
  type HomeConfig,
} from "@gettomo/core";
import { Effect } from "effect";
import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from "./file-registry.ts";

const header =
  "# GetTomo home defaults. Flags and GETTOMO_* environment variables override these values.\n";
export const homeConfigPath = (home: string): string => join(home, "config.yaml");

function validate(data: unknown): HomeConfig {
  if (
    typeof data !== "object" ||
    data === null ||
    Array.isArray(data) ||
    Object.keys(data).some((key) => !["runtime", "paseoUrl", "herdrSession"].includes(key))
  ) {
    throw new Error("Expected home defaults");
  }
  const { runtime, paseoUrl, herdrSession } = data as Record<string, unknown>;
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
  return {
    runtime,
    ...(paseoUrl !== undefined ? { paseoUrl } : {}),
    ...(herdrSession !== undefined ? { herdrSession } : {}),
  };
}

// Defaults are a flat mapping. Check key spellings before Bun collapses duplicate entries.
function rejectDuplicateKeys(source: string) {
  const lines = source.split(/\r\n?|\n/).filter((line) => {
    const text = line.trim();
    return text && !text.startsWith("#") && !/^(?:---|\.\.\.)(?:\s+#.*)?$/.test(text);
  });
  if (!lines.length) return;
  const first = lines[0]!;
  const flow = first.trimStart().startsWith("{");
  const indent = first.length - first.trimStart().length;
  // Within a flow mapping a comma inside a quoted scalar is part of that scalar.
  const entries = flow
    ? (lines
        .map((line) =>
          line.replace(/"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|(?:^|\s)#.*$/g, (match) =>
            match.startsWith('"') || match.startsWith("'") ? match : "",
          ),
        )
        .join("\n")
        .trim()
        .slice(1)
        .match(/(?:[^,"']|"[^"\\\r\n]*(?:\\.[^"\\\r\n]*)*"|'(?:[^'\r\n]|'')*')+/g) ?? [])
    : lines.filter((line) => line.length - line.trimStart().length === indent);
  const seen = new Set<unknown>();
  for (const entry of entries) {
    const match =
      /^\s*("[^"\\\r\n]*(?:\\.[^"\\\r\n]*)*"|'(?:[^'\r\n]|'')*'|[a-zA-Z][a-zA-Z0-9]*)\s*:/.exec(
        entry,
      );
    if (!match) {
      if (flow && /^\s*}\s*(?:#.*)?$/.test(entry)) continue;
      throw new Error("Expected a top-level default key");
    }
    const key = Bun.YAML.parse(match[1]!);
    if (seen.has(key)) throw new Error("Duplicate home default key");
    seen.add(key);
  }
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
      const { runtime, paseoUrl, herdrSession } = config;
      const path = homeConfigPath(home);
      const temp = join(home, ".config-" + randomUUID());
      const data = {
        runtime,
        ...(runtime === "paseo" && paseoUrl !== undefined ? { paseoUrl } : {}),
        ...(runtime === "herdr" && herdrSession !== undefined ? { herdrSession } : {}),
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
