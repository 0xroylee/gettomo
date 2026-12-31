import { randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createRpcClient, prepareRpcConnection } from "./client.js";
import { TomoError } from "./errors.js";
import type {
  AgentAvatar,
  RunData,
  CatalogGroup,
  CatalogFriend,
  TomoCatalog,
  TomoTurnReport,
  CreateTomoClientOptions,
} from "./types.js";

export interface GetTomoOptions extends Partial<CreateTomoClientOptions> {
  readonly model?: string;
}

export interface AgentDefinition {
  readonly role: string;
  readonly model?: string;
  readonly description?: string;
  /** Omit to keep a saved override, or use `avatar.off` to clear it. */
  readonly avatar?: AgentAvatar | undefined;
}
type TeamAgentDefinition = Omit<AgentDefinition, "avatar">;
export interface TeamDefinition {
  readonly name: string;
  readonly lead: string;
  readonly agents: Readonly<Record<string, string | TeamAgentDefinition>>;
}
export interface WaitOptions {
  readonly wait?: boolean;
  readonly timeoutMs?: number;
}
export interface AskOptions extends WaitOptions {
  /** Retry the same SDK call with this key and the original thread. CLI request IDs are separate. */
  readonly idempotencyKey?: string;
  readonly threadId?: string;
}
export interface RunOptions extends WaitOptions {
  readonly limit?: number;
  readonly idempotencyKey?: string;
}
export interface Team extends CatalogGroup {
  run(goal: string, options?: RunOptions): Promise<Run>;
}
export interface Run extends RunData {
  resume(options?: WaitOptions): Promise<Run>;
  cancel(): Promise<Run>;
}
export interface Agent extends CatalogFriend {
  ask(prompt: string, options?: AskOptions): Promise<Reply>;
}
export interface Reply {
  readonly id: number;
  readonly status: TomoTurnReport["task"]["status"];
  readonly result: string | null;
  readonly report: TomoTurnReport;
}
function reply(report: TomoTurnReport): Reply {
  const { id, status, result } = report.task;
  return { id, status, result, report };
}

function lookup<T extends { name: string; readable: boolean }>(
  entries: readonly T[],
  name: string,
): T {
  const entry = entries.find((item) => item.name === name);
  if (!entry)
    throw new TomoError(
      "not-found",
      "No matching roster entry. Check gettomo list or gettomo group list.",
    );
  if (!entry.readable)
    throw new TomoError("blocked", "Unreadable roster entry. Repair it before proceeding.");
  return entry;
}

type Rpc = ReturnType<typeof createRpcClient>;
const minimumCli = "0.5.0";
const incompatible = () =>
  new TomoError("usage", `Install gettomo@${minimumCli} or later for this SDK.`);

async function localCommand(cwd: string): Promise<readonly [string]> {
  for (let dir = cwd; ; dir = dirname(dir)) {
    const bin = join(dir, "node_modules", ".bin", "gettomo");
    try {
      await access(bin);
      return [bin];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        throw new TomoError("unavailable", "Cannot access local gettomo executable.");
    }
    if (dirname(dir) === dir) return ["gettomo"];
  }
}

export default class GetTomo {
  readonly #options: CreateTomoClientOptions;
  readonly #model: string | undefined;
  #host: string | undefined;

  constructor({ model, cwd = process.cwd(), ...options }: GetTomoOptions = {}) {
    const connection = prepareRpcConnection({ ...options, cwd });
    this.#options = {
      ...options,
      cwd,
      env: connection.env,
      command: options.command ? [...options.command] : undefined,
    };
    if (model !== undefined && (typeof model !== "string" || !model.trim()))
      throw new TomoError("invalid", "Expected a provider/model ID.");
    this.#host = options.hostId;
    this.#model = model;
  }

  async #withClient<T>(work: (client: Rpc) => Promise<T>): Promise<T> {
    const options = this.#options;
    const command = options.command ?? (await localCommand(options.cwd));
    const rpc = createRpcClient({ ...options, command, hostId: this.#host });
    try {
      const { version, host } = await rpc.sdkInfo().catch((error: unknown) => {
        if (error instanceof TomoError && error.rpcCode === -32601) throw incompatible();
        throw error;
      });
      const match = /^(\d+)\.(\d+)\.(\d+)(?:-[\w.-]+)?$/.exec(version);
      if (!match || (Number(match[1]) === 0 && Number(match[2]) < 5)) throw incompatible();
      if (!host || (this.#host !== undefined && this.#host !== host))
        throw new TomoError("conflict", "Runtime host changed.");
      this.#host = host;
      return await work(rpc);
    } finally {
      await rpc.close();
    }
  }

  async #send<T>(key: string, work: (rpc: Rpc) => Promise<T>): Promise<T> {
    try {
      return await this.#withClient(work);
    } catch (error) {
      if (error instanceof TomoError)
        throw new TomoError(error.code, error.message, error.rpcCode, key);
      throw error;
    }
  }

  readonly models = {
    list: () => this.#withClient(async (rpc) => (await rpc.catalog()).models),
  };

  #definition(catalog: TomoCatalog, name: string, input: TeamAgentDefinition) {
    if (!input || typeof input.role !== "string" || !input.role.trim())
      throw new TomoError("invalid", "Provide a non-empty role.");
    const saved = catalog.friends.find((f) => f.name === name);
    if (saved && !saved.readable)
      throw new TomoError("blocked", "Agent configuration is unreadable.");
    const defaults = catalog.models.filter((m) => m.isDefault);
    const model =
      input.model ??
      this.#model ??
      saved?.model ??
      (defaults.length === 1 ? defaults[0]?.id : undefined);
    if (!model)
      throw new TomoError(
        "invalid",
        "Specify a model as provider/model. Use tomo.models.list() to see ready models.",
      );
    return { name, model, role: input.role, description: input.description ?? input.role.trim() };
  }

  #agent(profile: CatalogFriend): Agent {
    return {
      ...profile,
      ask: (prompt, { threadId, idempotencyKey = randomUUID(), wait, timeoutMs } = {}) =>
        this.#send(idempotencyKey, async (rpc) =>
          reply(
            await rpc.spaceAsk({
              target: profile.name,
              threadId: threadId ?? idempotencyKey,
              requestId: idempotencyKey,
              prompt,
              wait,
              timeoutMs,
            }),
          ),
        ),
    };
  }

  readonly agents = {
    list: () =>
      this.#withClient(async (rpc) => (await rpc.catalog()).friends.map((f) => this.#agent(f))),
    retrieve: (name: string) =>
      this.#withClient(async (rpc) => this.#agent(lookup((await rpc.catalog()).friends, name))),
    create: (input: AgentDefinition & { readonly name: string }) =>
      this.#withClient(async (rpc) => {
        await rpc.ensureBot({
          ...this.#definition(await rpc.catalog(), input.name, input),
          avatar: input.avatar,
        });
        return this.#agent(lookup((await rpc.catalog()).friends, input.name));
      }),
    resume: (taskId: number, options: WaitOptions = {}) =>
      this.#withClient(async (rpc) => reply(await rpc.spaceResume({ ...options, taskId }))),
    history: (taskId: number) => this.#withClient((rpc) => rpc.spaceThread({ taskId })),
  };
  history(taskId: number) {
    return this.#withClient((rpc) => rpc.thread(taskId));
  }
  briefing() {
    return this.#withClient((rpc) => rpc.spaceBriefing({}));
  }

  readonly teams = {
    list: () =>
      this.#withClient(async (rpc) =>
        (await rpc.catalog()).groups.map((group) => this.#team(group)),
      ),
    retrieve: (name: string) =>
      this.#withClient(async (rpc) => this.#team(lookup((await rpc.catalog()).groups, name))),
    create: ({ name, lead, agents }: TeamDefinition) =>
      this.#withClient(async (rpc) => {
        if (
          !agents ||
          typeof agents !== "object" ||
          Array.isArray(agents) ||
          !Object.hasOwn(agents, lead)
        )
          throw new TomoError("invalid", "Define the team leader in agents.");
        const catalog = await rpc.catalog();
        const definitions = Object.entries(agents).map(([key, value]) =>
          this.#definition(catalog, key, typeof value === "string" ? { role: value } : value),
        );
        return this.#team(await rpc.ensureTeam({ name, lead, agents: definitions }));
      }),
  };
  #team(group: CatalogGroup): Team {
    return {
      ...group,
      run: (prompt, { idempotencyKey = randomUUID(), limit, wait, timeoutMs } = {}) =>
        this.#send(idempotencyKey, async (rpc) => {
          return this.#run(
            await rpc.runCreate({
              name: group.name,
              prompt,
              requestId: idempotencyKey,
              limit,
              wait,
              timeoutMs,
            }),
          );
        }),
    };
  }

  #run(data: RunData): Run {
    return {
      ...data,
      resume: (options) => this.runs.resume(data.id, options),
      cancel: () => this.runs.cancel(data.id),
    };
  }

  readonly runs = {
    list: () =>
      this.#withClient((rpc) =>
        rpc.runList().catch((error: unknown) => {
          if (error instanceof TomoError && error.rpcCode === -32601)
            throw new TomoError("usage", "Install gettomo@0.5.6 or later for runs.list().");
          throw error;
        }),
      ),
    retrieve: (id: number) => this.#withClient(async (rpc) => this.#run(await rpc.runRetrieve(id))),
    resume: (id: number, options: WaitOptions = {}) =>
      this.#withClient(async (rpc) => this.#run(await rpc.runResume({ ...options, id }))),
    cancel: (id: number) => this.#withClient(async (rpc) => this.#run(await rpc.runCancel(id))),
  };
}
