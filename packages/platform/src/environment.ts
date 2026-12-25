export type Environment = Readonly<Record<string, string | undefined>>;

/** The modern setting takes precedence even when explicitly empty. */
export const gettomoEnv = (env: Environment, setting: string): string | undefined =>
  env["GETTOMO_" + setting] ?? env["FRIENDS_" + setting];

/** Search the supplied PATH without consulting the current process environment. */
export const findExecutable = (env: Environment, name: string): string | null =>
  Bun.which(name, { PATH: env["PATH"] ?? "" });
