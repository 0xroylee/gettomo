import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  type FriendConfig,
  type FriendEntry,
  type FriendPaths,
  type FriendProfile,
  type FriendRegistry,
  FriendsError,
  type GroupConfig,
  type GroupEntry,
  memoryHeader,
  nameProblem,
  parseModelRef,
} from "@uragentfriends/core";
import { Effect } from "effect";

type RegistryShape = (typeof FriendRegistry)["Service"];

const CONFIG_HEADER = "# Friend settings. Edit freely; 'model' applies to new sessions only.\n";
const GROUP_HEADER = "# Group settings. The lead coordinates; members may receive assignments.\n";

/** Marks a file the user must repair. Carried as an exception so read helpers stay simple. */
class Damaged extends Error {}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

const readText = (path: string, label: string): string => {
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    throw new Damaged(
      `${label} cannot be read (${(error as NodeJS.ErrnoException).code ?? error})`,
    );
  }
  try {
    return strictUtf8.decode(bytes);
  } catch {
    throw new Damaged(`${label} is not valid UTF-8`);
  }
};

const parseYaml = (text: string, label: string): Record<string, unknown> => {
  let data: unknown;
  try {
    data = Bun.YAML.parse(text);
  } catch (error) {
    throw new Damaged(`${label} is not valid YAML (${(error as Error).message})`);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new Damaged(`${label} must be a YAML mapping`);
  }
  return data as Record<string, unknown>;
};

const field = (data: Record<string, unknown>, key: string, label: string): string => {
  const value = data[key];
  if (typeof value !== "string") throw new Damaged(`${label} needs a string "${key}"`);
  return value;
};

const parseFriendConfig = (text: string, name: string): FriendConfig => {
  const label = "friend.yaml";
  const data = parseYaml(text, label);
  const configName = field(data, "name", label);
  if (configName !== name) {
    throw new Damaged(`${label} names "${configName}" but lives in the "${name}" directory`);
  }
  const preset = field(data, "preset", label);
  if (preset !== "manager" && preset !== "engineer" && preset !== "custom") {
    throw new Damaged(`${label} has unknown preset "${preset}"`);
  }
  const model = field(data, "model", label);
  if (parseModelRef(model) === null) {
    throw new Damaged(`${label} model "${model}" is not provider/model`);
  }
  const description = data["description"] ?? "";
  if (typeof description !== "string") throw new Damaged(`${label} description must be a string`);
  return { name, preset, model, description, createdAt: field(data, "createdAt", label) };
};

const parseGroupConfig = (text: string, name: string): GroupConfig => {
  const label = `groups/${name}.yaml`;
  const data = parseYaml(text, label);
  const groupName = field(data, "name", label);
  if (groupName !== name) throw new Damaged(`${label} names "${groupName}"`);
  const lead = field(data, "lead", label);
  const members = data["members"];
  if (!Array.isArray(members) || members.some((m) => typeof m !== "string")) {
    throw new Damaged(`${label} needs a "members" list of friend names`);
  }
  for (const member of members as Array<string>) {
    if (nameProblem("friend", member) !== null) {
      throw new Damaged(`${label} has invalid member "${member}" (groups contain friends only)`);
    }
  }
  if (!members.includes(lead)) throw new Damaged(`${label} lead "${lead}" is not a member`);
  return {
    name,
    lead,
    members: members as Array<string>,
    createdAt: field(data, "createdAt", label),
  };
};

/** New state is private to the user: directories 0700, files 0600 (POSIX; umask can only narrow it). */
export const PRIVATE_DIR_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;
const privateFile = { flag: "wx", mode: PRIVATE_FILE_MODE } as const;

const writeAtomic = (path: string, text: string): void => {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, text, privateFile);
  renameSync(temp, path);
};

const friendYaml = (config: FriendConfig): string =>
  CONFIG_HEADER +
  Bun.YAML.stringify(
    {
      name: config.name,
      preset: config.preset,
      model: config.model,
      description: config.description,
      createdAt: config.createdAt,
    },
    null,
    2,
  ) +
  "\n";

const groupYaml = (group: GroupConfig): string =>
  GROUP_HEADER +
  Bun.YAML.stringify(
    { name: group.name, lead: group.lead, members: [...group.members], createdAt: group.createdAt },
    null,
    2,
  ) +
  "\n";

const errnoCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

const storageError = (action: string, error: unknown) =>
  new FriendsError({ code: "storage", message: `cannot ${action}: ${(error as Error).message}` });

const blocked = (kind: string, name: string, problem: string, repair: string) =>
  new FriendsError({
    code: "blocked",
    message: `${kind} "${name}" is unreadable: ${problem}. The file was left unchanged and work that needs it is blocked; ${repair}`,
  });

const entries = (dir: string, accept: (entry: string) => boolean): Array<string> => {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((entry) => !entry.startsWith(".") && accept(entry))
    .toSorted();
};

/** Friends and groups as editable files under one home directory. */
export const makeFileRegistry = (home: string): RegistryShape => {
  const friendsDir = join(home, "friends");
  const groupsDir = join(home, "groups");
  const paths = (name: string): FriendPaths => {
    const dir = join(friendsDir, name);
    return {
      dir,
      config: join(dir, "friend.yaml"),
      role: join(dir, "ROLE.md"),
      memory: join(dir, "MEMORY.md"),
    };
  };
  const groupPath = (name: string) => join(groupsDir, `${name}.yaml`);

  const loadFriend = (name: string): FriendProfile | "missing" => {
    const p = paths(name);
    if (!existsSync(p.dir)) return "missing";
    if (!statSync(p.dir).isDirectory()) throw new Damaged(`${p.dir} is not a directory`);
    const config = parseFriendConfig(readText(p.config, "friend.yaml"), name);
    const role = readText(p.role, "ROLE.md");
    const memory = existsSync(p.memory) ? readText(p.memory, "MEMORY.md") : memoryHeader(name);
    return { ...config, role, memory };
  };

  const readFriend = (name: string) =>
    Effect.suspend(() => {
      try {
        const loaded = loadFriend(name);
        if (loaded === "missing") {
          return Effect.fail(
            new FriendsError({
              code: "not-found",
              message: `no friend named "${name}". Run 'friends list' to see friends.`,
            }),
          );
        }
        return Effect.succeed(loaded);
      } catch (error) {
        if (error instanceof Damaged) {
          return Effect.fail(
            blocked("friend", name, error.message, `repair the files in ${paths(name).dir}.`),
          );
        }
        return Effect.fail(storageError(`read friend "${name}"`, error));
      }
    });

  const loadGroup = (name: string): GroupConfig | "missing" => {
    const path = groupPath(name);
    if (!existsSync(path)) return "missing";
    return parseGroupConfig(readText(path, `groups/${name}.yaml`), name);
  };

  const readGroup = (name: string) =>
    Effect.suspend(() => {
      try {
        const loaded = loadGroup(name);
        if (loaded === "missing") {
          return Effect.fail(
            new FriendsError({
              code: "not-found",
              message: `no group named "${name}". Run 'friends group list' to see groups.`,
            }),
          );
        }
        return Effect.succeed(loaded);
      } catch (error) {
        if (error instanceof Damaged) {
          return Effect.fail(blocked("group", name, error.message, `repair ${groupPath(name)}.`));
        }
        return Effect.fail(storageError(`read group "${name}"`, error));
      }
    });

  return {
    home,
    paths,
    groupPath,
    init: () =>
      Effect.try({
        try: () => {
          const created: Array<string> = [];
          for (const dir of [home, friendsDir, groupsDir]) {
            if (!existsSync(dir)) {
              mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
              created.push(dir);
            }
          }
          return created;
        },
        catch: (error) => storageError(`create ${home}`, error),
      }),
    listFriends: () =>
      Effect.suspend(() => {
        try {
          const names = entries(friendsDir, (entry) => !entry.endsWith(".tmp"));
          const result: Array<FriendEntry> = [];
          for (const name of names) {
            const problem = nameProblem("friend", name);
            if (problem !== null) {
              result.push({ _tag: "Unreadable", name, problem });
              continue;
            }
            try {
              const loaded = loadFriend(name);
              if (loaded !== "missing") {
                const { role: _role, memory: _memory, ...friend } = loaded;
                result.push({ _tag: "Readable", friend });
              }
            } catch (error) {
              if (!(error instanceof Damaged)) throw error;
              result.push({ _tag: "Unreadable", name, problem: error.message });
            }
          }
          return Effect.succeed(result);
        } catch (error) {
          return Effect.fail(storageError("list friends", error));
        }
      }),
    readFriend,
    createFriend: (profile) =>
      Effect.try({
        try: () => {
          const p = paths(profile.name);
          mkdirSync(friendsDir, { recursive: true, mode: PRIVATE_DIR_MODE });
          mkdirSync(p.dir, { mode: PRIVATE_DIR_MODE });
          writeFileSync(p.config, friendYaml(profile), privateFile);
          writeFileSync(p.role, profile.role, privateFile);
          writeFileSync(p.memory, profile.memory, privateFile);
          return p;
        },
        catch: (error) =>
          errnoCode(error) === "EEXIST"
            ? new FriendsError({
                code: "conflict",
                message: `friend "${profile.name}" already exists (${paths(profile.name).dir})`,
              })
            : storageError(`create friend "${profile.name}"`, error),
      }),
    writeConfig: (config) =>
      Effect.try({
        try: () => writeAtomic(paths(config.name).config, friendYaml(config)),
        catch: (error) => storageError(`update friend "${config.name}"`, error),
      }),
    writeRole: (name, role) =>
      Effect.try({
        try: () => writeAtomic(paths(name).role, role),
        catch: (error) => storageError(`update the role of "${name}"`, error),
      }),
    appendMemory: (name, line) =>
      Effect.try({
        try: () => {
          const path = paths(name).memory;
          if (!existsSync(path)) {
            writeFileSync(path, `${memoryHeader(name)}- ${line}\n`, privateFile);
            return;
          }
          const current = readFileSync(path, "utf8");
          appendFileSync(
            path,
            `${current.endsWith("\n") || current === "" ? "" : "\n"}- ${line}\n`,
          );
        },
        catch: (error) => storageError(`update the memory of "${name}"`, error),
      }),
    listGroups: () =>
      Effect.suspend(() => {
        try {
          const result: Array<GroupEntry> = [];
          for (const file of entries(groupsDir, (entry) => entry.endsWith(".yaml"))) {
            const name = file.slice(0, -".yaml".length);
            const problem = nameProblem("group", name);
            if (problem !== null) {
              result.push({ _tag: "Unreadable", name, problem });
              continue;
            }
            try {
              const loaded = loadGroup(name);
              if (loaded !== "missing") result.push({ _tag: "Readable", group: loaded });
            } catch (error) {
              if (!(error instanceof Damaged)) throw error;
              result.push({ _tag: "Unreadable", name, problem: error.message });
            }
          }
          return Effect.succeed(result);
        } catch (error) {
          return Effect.fail(storageError("list groups", error));
        }
      }),
    readGroup,
    createGroup: (group) =>
      Effect.try({
        try: () => {
          const path = groupPath(group.name);
          mkdirSync(dirname(path), { recursive: true, mode: PRIVATE_DIR_MODE });
          writeFileSync(path, groupYaml(group), privateFile);
          return path;
        },
        catch: (error) =>
          errnoCode(error) === "EEXIST"
            ? new FriendsError({
                code: "conflict",
                message: `group "${group.name}" already exists`,
              })
            : storageError(`create group "${group.name}"`, error),
      }),
  };
};
