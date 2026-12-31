import { Effect } from "effect";
import { failWith } from "./errors.ts";
import {
  avatarChoice,
  AVATAR_REQUIREMENT,
  type FriendConfig,
  type FriendProfile,
  type GroupConfig,
  formatModelRef,
  isValidAvatar,
  nameProblem,
  parseModelRef,
  type ProviderInfo,
} from "./model.ts";
import { AgentRuntime, FriendRegistry, HostEnv, Ledger } from "./ports.ts";
import { isPresetId, presets } from "./presets.ts";
import { isMemoryDate } from "./memory.ts";
import { memoryEntries, memoryHeader } from "./prompts.ts";

const configOf = (profile: FriendProfile): FriendConfig => ({
  name: profile.name,
  preset: profile.preset,
  model: profile.model,
  requestedModel: profile.requestedModel,
  description: profile.description,
  ...(profile.avatar !== undefined ? { avatar: profile.avatar } : {}),
  ...(profile.skills !== undefined ? { skills: profile.skills } : {}),
  createdAt: profile.createdAt,
});

const modelBinding = (
  model: string,
  selector?: string,
): Pick<FriendConfig, "model" | "requestedModel"> => ({
  model,
  requestedModel: selector === model ? undefined : selector,
});

export const checkName = (kind: "friend" | "group", name: string) => {
  const problem = nameProblem(kind, name);
  return problem === null ? Effect.void : failWith("invalid", problem);
};

// ---------------------------------------------------------------------------
// Home, models and friends

export const initHome = Effect.gen(function* () {
  const registry = yield* FriendRegistry;
  const ledger = yield* Ledger;
  const created = yield* registry.init();
  yield* ledger.init();
  return { home: registry.home, ledger: ledger.location, created };
});

export const listModels = (provider?: string) =>
  Effect.gen(function* () {
    const runtime = yield* AgentRuntime;
    const providers = yield* runtime.providers();
    return provider === undefined ? providers : providers.filter((p) => p.id === provider);
  });

export const isUsable = (provider: ProviderInfo): boolean =>
  provider.enabled && provider.status === "ready";

/** Checks `provider/model` against the runtime's live catalog and returns the canonical ID. */
export const validateModel = (value: string) =>
  Effect.gen(function* () {
    const ref = parseModelRef(value);
    if (ref === null) {
      return yield* failWith(
        "invalid",
        `model "${value}" must look like provider/model, for example claude/claude-opus-5-5`,
      );
    }
    const runtime = yield* AgentRuntime;
    const providers = yield* runtime.providers();
    const provider = providers.find((p) => p.id === ref.provider);
    if (provider === undefined) {
      return yield* failWith(
        "invalid",
        `unknown provider "${ref.provider}". Run 'gettomo models' to list available models.`,
      );
    }
    if (!isUsable(provider)) {
      return yield* failWith(
        "invalid",
        `provider "${provider.id}" is not available (status: ${provider.enabled ? provider.status : "disabled"})`,
      );
    }
    const model = provider.models.find((m) => m.id === ref.model || m.aliases.includes(ref.model));
    if (model === undefined) {
      return yield* failWith(
        "invalid",
        `provider "${provider.id}" has no model "${ref.model}". Run 'gettomo models --provider ${provider.id}'.`,
      );
    }
    return formatModelRef({ provider: provider.id, model: model.id });
  });

export interface CreateFriendInput {
  readonly name: string;
  readonly preset?: string | undefined;
  readonly role?: string | undefined;
  readonly model: string;
  readonly description?: string | undefined;
  readonly avatar?: string | undefined;
}

interface CreationOptions {
  readonly ensure?: boolean;
  /** Reuse a compatible avatar from the same validated snapshot used for the write. */
  readonly keepAvatar?: (saved: string | undefined) => string | undefined;
}
const prepareFriend = (input: CreateFriendInput, options?: CreationOptions) =>
  Effect.gen(function* () {
    const registry = yield* FriendRegistry;
    const host = yield* HostEnv;
    yield* checkName("friend", input.name);
    if (input.preset !== undefined && input.role !== undefined) {
      return yield* failWith("usage", "use either --preset or --role, not both");
    }
    if (input.preset === undefined && input.role === undefined) {
      return yield* failWith(
        "usage",
        "choose a role: --preset manager, --preset engineer, or --role <text>",
      );
    }
    if (input.preset !== undefined && !isPresetId(input.preset)) {
      return yield* failWith(
        "invalid",
        `unknown preset "${input.preset}" (available: ${Object.keys(presets).join(", ")})`,
      );
    }
    if (input.role?.trim() === "") return yield* failWith("invalid", "role text is empty");
    const override =
      options?.ensure && input.avatar === avatarChoice.off ? undefined : input.avatar;
    if (override !== undefined && !isValidAvatar(override)) {
      return yield* failWith("invalid", AVATAR_REQUIREMENT);
    }
    const saved = options?.ensure
      ? yield* Effect.catchIf(
          registry.readFriend(input.name),
          (error) => error.code === "not-found",
          () => Effect.succeed(null),
        )
      : null;
    const model =
      saved !== null && (saved.model === input.model || saved.requestedModel === input.model)
        ? saved.model
        : yield* validateModel(input.model);
    const preset =
      input.preset !== undefined && isPresetId(input.preset) ? presets[input.preset] : null;
    const profile: FriendProfile = {
      name: input.name,
      preset: preset?.id ?? "custom",
      ...modelBinding(model, options?.ensure ? input.model : undefined),
      description: input.description ?? preset?.description ?? "",
      ...(override !== undefined ? { avatar: override } : {}),
      createdAt: host.now(),
      role: preset?.role ?? `${(input.role ?? "").trim()}\n`,
      memory: memoryHeader(input.name),
    };
    const confirm = (existing: FriendProfile) =>
      existing.preset === profile.preset &&
      existing.model === profile.model &&
      existing.role === profile.role &&
      existing.description === profile.description
        ? Effect.succeed(existing)
        : failWith("conflict", "Bot name is already bound to a different definition.");
    const reconcileAvatar = (existing: FriendProfile) =>
      Effect.gen(function* () {
        const chosen = options?.keepAvatar?.(existing.avatar) ?? override;
        if (input.avatar === undefined || existing.avatar === chosen)
          return { profile: existing, paths: registry.paths(input.name) };
        const updated = { ...existing, avatar: chosen };
        yield* registry.writeConfig(configOf(updated), existing);
        return { profile: updated, paths: registry.paths(input.name) };
      });
    if (saved !== null) return reconcileAvatar(yield* confirm(saved));
    return Effect.gen(function* () {
      const created = yield* Effect.result(registry.createFriend(profile));
      if (created._tag === "Success") return { profile, paths: created.success };
      if (options?.ensure && created.failure.code === "conflict") {
        const existing = yield* confirm(yield* registry.readFriend(input.name));
        return yield* reconcileAvatar(existing);
      }
      return yield* Effect.fail(created.failure);
    });
  });

export const createFriend = (input: CreateFriendInput, options?: CreationOptions) =>
  Effect.flatten(prepareFriend(input, options));

export const listFriends = Effect.gen(function* () {
  const registry = yield* FriendRegistry;
  return yield* registry.listFriends();
});

export const showFriend = (name: string) =>
  Effect.gen(function* () {
    const registry = yield* FriendRegistry;
    const ledger = yield* Ledger;
    yield* checkName("friend", name);
    const { requestedModel: _requestedModel, ...profile } = yield* registry.readFriend(name);
    const sessions = yield* ledger.listSessions().pipe(
      Effect.map((all) => all.filter((s) => s.friend === name)),
      Effect.orElseSucceed(() => null),
    );
    return { profile, paths: registry.paths(name), sessions };
  });

export const friendSettings = ["model", "description", "avatar"] as const;

export const setFriend = (name: string, key: string, value: string) =>
  Effect.gen(function* () {
    const registry = yield* FriendRegistry;
    yield* checkName("friend", name);
    const profile = yield* registry.readFriend(name);
    const config = configOf(profile);
    switch (key) {
      case "model": {
        const model = yield* validateModel(value);
        yield* registry.writeConfig(
          {
            ...config,
            ...modelBinding(model, config.requestedModel === undefined ? undefined : value),
          },
          config,
        );
        return { key, previous: config.model, value: model };
      }
      case "description":
        yield* registry.writeConfig({ ...config, description: value }, config);
        return { key, previous: config.description, value };
      case "avatar": {
        const previous = config.avatar ?? avatarChoice.off;
        if (value === avatarChoice.off) {
          const { avatar: omitted, ...rest } = config;
          void omitted;
          yield* registry.writeConfig(rest, config);
          return { key, previous, value: avatarChoice.off };
        }
        if (!isValidAvatar(value)) return yield* failWith("invalid", AVATAR_REQUIREMENT);
        yield* registry.writeConfig({ ...config, avatar: value }, config);
        return { key, previous, value };
      }
      default:
        return yield* failWith(
          "invalid",
          `unknown setting "${key}" (settable: ${friendSettings.join(", ")})`,
        );
    }
  });

export const replaceRole = (name: string, role: string) =>
  Effect.gen(function* () {
    const registry = yield* FriendRegistry;
    yield* checkName("friend", name);
    yield* registry.readFriend(name);
    if (role.trim() === "") return yield* failWith("invalid", "role text is empty");
    yield* registry.writeRole(name, role.endsWith("\n") ? role : `${role}\n`);
    return registry.paths(name);
  });

export interface UpdateFriendInput {
  readonly name: string;
  readonly model: string;
  readonly description: string;
  readonly role?: string | undefined;
}

export const updateFriend = (input: UpdateFriendInput) =>
  Effect.gen(function* () {
    const registry = yield* FriendRegistry;
    yield* checkName("friend", input.name);
    const profile = yield* registry.readFriend(input.name);
    if (input.role !== undefined && input.role.trim() === "") {
      return yield* failWith("invalid", "role text is empty");
    }
    const model = yield* validateModel(input.model);
    yield* registry.writeConfig(
      {
        ...configOf(profile),
        ...modelBinding(model, profile.requestedModel === undefined ? undefined : input.model),
        description: input.description,
      },
      configOf(profile),
    );
    if (input.role !== undefined) {
      yield* registry.writeRole(
        input.name,
        input.role.endsWith("\n") ? input.role : `${input.role}\n`,
      );
    }
    return { paths: registry.paths(input.name) };
  });

/**
 * Paths to open in an editor. An unreadable friend is still returned with its problem,
 * because editing the files is how it gets repaired.
 */
export const editablePaths = (name: string) =>
  Effect.gen(function* () {
    const registry = yield* FriendRegistry;
    yield* checkName("friend", name);
    const read = yield* Effect.result(registry.readFriend(name));
    if (read._tag === "Failure" && read.failure.code !== "blocked") {
      return yield* Effect.fail(read.failure);
    }
    return {
      paths: registry.paths(name),
      problem: read._tag === "Failure" ? read.failure.message : null,
    };
  });

export const remember = (name: string, text: string) =>
  Effect.gen(function* () {
    const registry = yield* FriendRegistry;
    const host = yield* HostEnv;
    yield* checkName("friend", name);
    yield* registry.readFriend(name);
    const entry = text.replace(/\s+/g, " ").trim();
    if (entry === "") return yield* failWith("usage", "nothing to remember: the text is empty");
    const line = `${host.now().slice(0, 10)}: ${entry}`;
    yield* registry.appendMemory(name, line);
    return { friend: name, entry: line, path: registry.paths(name).memory };
  });

export const compactMemory = (name: string, before: string | null, approval: string | undefined) =>
  Effect.gen(function* () {
    yield* checkName("friend", name);
    if (before !== null && !isMemoryDate(before))
      return yield* failWith("usage", "--before requires a valid YYYY-MM-DD date");
    if (approval !== undefined && !approval.trim())
      return yield* failWith("usage", "--approve requires a nonempty preview code");
    const registry = yield* FriendRegistry;
    const result = yield* registry.compactMemory(name, before, approval);
    return {
      friend: name,
      path: registry.paths(name).memory,
      home: registry.home,
      before,
      ...result,
    };
  });

export const readMemory = (name: string) =>
  Effect.gen(function* () {
    const registry = yield* FriendRegistry;
    yield* checkName("friend", name);
    const profile = yield* registry.readFriend(name);
    return {
      friend: name,
      entries: memoryEntries(profile.memory),
      path: registry.paths(name).memory,
    };
  });

// ---------------------------------------------------------------------------
// Groups

export interface CreateGroupInput {
  readonly name: string;
  readonly lead: string;
  readonly members: ReadonlyArray<string>;
}

export const createGroup = (input: CreateGroupInput) =>
  Effect.gen(function* () {
    const registry = yield* FriendRegistry;
    const host = yield* HostEnv;
    yield* checkName("group", input.name);
    const members = [input.lead, ...input.members].filter((m, i, all) => all.indexOf(m) === i);
    for (const member of members) {
      if (member.startsWith("@")) {
        return yield* failWith(
          "invalid",
          `"${member}" is a group; groups contain friends only, so delegation stays one level deep`,
        );
      }
      yield* checkName("friend", member);
      yield* registry.readFriend(member);
    }
    const group: GroupConfig = {
      name: input.name,
      lead: input.lead,
      members,
      createdAt: host.now(),
    };
    const path = yield* registry.createGroup(group);
    return { group, path };
  });

/** Validate every profile and the saved team before publishing any missing entries.
 * Each individual create is exclusive, so an interrupted batch can be replayed. */
export const ensureTeam = (input: {
  name: string;
  lead: string;
  agents: readonly CreateFriendInput[];
}) =>
  Effect.gen(function* () {
    const registry = yield* FriendRegistry;
    yield* checkName("group", input.name);
    const members = input.agents.map((agent) => agent.name);
    if (!members.includes(input.lead) || new Set(members).size !== members.length)
      return yield* failWith("invalid", "The leader must be among the unique team members.");
    const confirm = (group: GroupConfig) =>
      group.lead === input.lead &&
      group.members.length === members.length &&
      members.every((member) => group.members.includes(member))
        ? Effect.succeed(group)
        : failWith("conflict", "Team has a different leader or membership.");
    const saved = yield* Effect.catchIf(
      registry.readGroup(input.name),
      (error) => error.code === "not-found",
      () => Effect.succeed(null),
    );
    if (saved) yield* confirm(saved);
    const writes = yield* Effect.forEach(input.agents, (agent) =>
      prepareFriend(agent, { ensure: true }),
    );
    for (const write of writes) yield* write;
    if (saved) return saved;
    const result = yield* Effect.result(
      createGroup({ name: input.name, lead: input.lead, members }),
    );
    if (result._tag === "Success") return result.success.group;
    if (result.failure.code !== "conflict") return yield* Effect.fail(result.failure);
    return yield* confirm(yield* registry.readGroup(input.name));
  });

export const listGroups = Effect.gen(function* () {
  const registry = yield* FriendRegistry;
  return yield* registry.listGroups();
});

export const showGroup = (name: string) =>
  Effect.gen(function* () {
    const registry = yield* FriendRegistry;
    yield* checkName("group", name);
    const group = yield* registry.readGroup(name);
    return { group, path: registry.groupPath(name) };
  });
