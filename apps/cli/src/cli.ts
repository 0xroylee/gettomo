import { descriptor as channels } from "@uragentfriends/channels";
import type { AdapterDescriptor } from "@uragentfriends/core";
import { descriptor as runtimes } from "@uragentfriends/runtimes";
import { descriptor as storage } from "@uragentfriends/storage";
import packageJson from "../package.json" with { type: "json" };

export const name = "friends";
export const version: string = packageJson.version;

export interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const adapterPackages: ReadonlyArray<AdapterDescriptor> = [runtimes, storage, channels];

export const helpText = (): string =>
  [
    `${name} ${version}`,
    "",
    `Usage: ${name} [options]`,
    "",
    "Options:",
    "  -h, --help     Show this help and exit",
    "  -v, --version  Print the version and exit",
    "",
    "Adapter packages:",
    ...adapterPackages.map(
      (entry) => `  ${entry.kind.padEnd(8)} ${entry.package} (${entry.adapters.length} adapters)`,
    ),
    "",
  ].join("\n");

/** Parses arguments and returns output without touching the process, so tests can call it directly. */
export const run = (argv: ReadonlyArray<string>): CliResult => {
  const [first, ...rest] = argv;
  if (first === undefined || first === "-h" || first === "--help") {
    return rest.length === 0
      ? { exitCode: 0, stdout: helpText(), stderr: "" }
      : usageError(`unexpected argument: ${rest[0]}`);
  }
  if (first === "-v" || first === "--version") {
    return rest.length === 0
      ? { exitCode: 0, stdout: `${version}\n`, stderr: "" }
      : usageError(`unexpected argument: ${rest[0]}`);
  }
  return usageError(
    first.startsWith("-") ? `unknown option: ${first}` : `unknown command: ${first}`,
  );
};

const usageError = (message: string): CliResult => ({
  exitCode: 2,
  stdout: "",
  stderr: `${name}: ${message}\nRun '${name} --help' for usage.\n`,
});
