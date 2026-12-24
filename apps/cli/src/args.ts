/** A small argument parser: each command declares its value flags and boolean flags. */

export interface FlagSpec {
  readonly values?: ReadonlyArray<string>;
  readonly booleans?: ReadonlyArray<string>;
  /** Value flags that may be given more than once; read them from `lists`. */
  readonly lists?: ReadonlyArray<string>;
}

export interface Parsed {
  readonly positionals: ReadonlyArray<string>;
  readonly values: ReadonlyMap<string, string>;
  readonly booleans: ReadonlySet<string>;
  readonly lists: ReadonlyMap<string, ReadonlyArray<string>>;
}

export class UsageError extends Error {}

/** Flags accepted by every command. */
export const globalFlags: Required<Omit<FlagSpec, "lists">> = {
  values: ["home", "paseo-url", "runtime", "color"],
  booleans: ["json", "help"],
};

export const parseArgs = (argv: ReadonlyArray<string>, spec: FlagSpec): Parsed => {
  const valueFlags = new Set([...(spec.values ?? []), ...globalFlags.values]);
  const booleanFlags = new Set([...(spec.booleans ?? []), ...globalFlags.booleans]);
  const positionals: Array<string> = [];
  const values = new Map<string, string>();
  const booleans = new Set<string>();
  const listFlags = new Set(spec.lists ?? []);
  const lists = new Map<string, Array<string>>();
  let flagsDone = false;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] as string;
    if (
      flagsDone ||
      !token.startsWith("-") ||
      token === "-" ||
      (/^-\d+$/.test(token) && (positionals[0] === "bind" || positionals[0] === "unbind"))
    ) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      flagsDone = true;
      continue;
    }
    if (token === "-h") {
      booleans.add("help");
      continue;
    }
    if (token === "-y" && booleanFlags.has("yes")) {
      booleans.add("yes");
      continue;
    }
    if (!token.startsWith("--")) throw new UsageError(`unknown option: ${token}`);
    const eq = token.indexOf("=");
    const name = token.slice(2, eq === -1 ? undefined : eq);
    if (listFlags.has(name)) {
      const value = eq === -1 ? argv[++i] : token.slice(eq + 1);
      if (value === undefined) throw new UsageError(`option --${name} needs a value`);
      lists.set(name, [...(lists.get(name) ?? []), value]);
    } else if (valueFlags.has(name)) {
      const value = eq === -1 ? argv[++i] : token.slice(eq + 1);
      if (value === undefined) throw new UsageError(`option --${name} needs a value`);
      if (values.has(name)) throw new UsageError(`option --${name} was given twice`);
      values.set(name, value);
    } else if (booleanFlags.has(name)) {
      if (eq !== -1) throw new UsageError(`option --${name} takes no value`);
      booleans.add(name);
    } else {
      throw new UsageError(`unknown option: --${name}`);
    }
  }
  return { positionals, values, booleans, lists };
};
