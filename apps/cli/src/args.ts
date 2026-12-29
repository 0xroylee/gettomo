/** A small argument parser: each command declares its value flags and boolean flags. */

export interface FlagSpec {
  /** Pass the tail of <verb> <name> through as positionals, except global flags. */
  readonly forwardAfter?: string;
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
export const globalFlags: Required<Pick<FlagSpec, "values" | "booleans">> = {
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
    const forward = positionals.length >= 2 && positionals[0] === spec.forwardAfter;
    if (forward && !flagsDone) {
      if (token === "--") flagsDone = true;
      const key = token.split("=", 1)[0]!.slice(2);
      if (
        token !== "-h" &&
        !(
          token.startsWith("--") &&
          (globalFlags.values.includes(key) || globalFlags.booleans.includes(key))
        )
      ) {
        positionals.push(token);
        continue;
      }
    }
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
      // Never feed a private worker option to a global validator as its value.
      if (
        value === undefined ||
        (spec.forwardAfter &&
          globalFlags.values.includes(name) &&
          eq === -1 &&
          value.startsWith("-"))
      )
        throw new UsageError(`option --${name} needs a value`);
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
