import { createInterface } from "node:readline";
import { FriendsError } from "@gettomo/core";
import { isValidPaseoUrl, probeTerminalHost } from "@gettomo/runtimes";
import { readHomeConfigSync } from "@gettomo/storage";
import type { Parsed } from "../args.ts";
import type { CliIo } from "../cli-context.ts";
import { createPromptDriver, SetupCancelledError } from "./prompts.ts";
import { reachable, resolvePaseoUrl } from "./setup.ts";
import { inline } from "./theme.ts";

const clean = (s: unknown) => typeof s === "string" && s === inline(s);

interface Field {
  label: string;
  defaultValue?: string;
}

export async function setupPlugin(
  parsed: Parsed,
  io: CliIo,
  home: string,
  invoke: (request: object) => unknown,
) {
  const url = resolvePaseoUrl(parsed, io, readHomeConfigSync(home));
  const [paseo, orca] = await Promise.all([
    isValidPaseoUrl(url) &&
      ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname) &&
      reachable(url),
    probeTerminalHost("orca", io.env),
  ]);
  const request = { setup: true, available: { paseo, orca: !!orca.binary } };
  const form = invoke(request) as {
    lines: string[];
    fields: Field[];
    confirm: string;
    revision: string;
  };
  const invalid = new FriendsError({ code: "invalid", message: "Invalid plugin setup response." });
  if (
    !Array.isArray(form?.lines) ||
    !form.lines.every(clean) ||
    !clean(form.confirm) ||
    !Array.isArray(form.fields) ||
    !form.fields.every(
      (field) =>
        clean(field?.label) && (field.defaultValue === undefined || clean(field.defaultValue)),
    ) ||
    typeof form.revision !== "string"
  )
    throw invalid;

  const write = (s: string) => io.writeError?.(s);
  for (const line of form.lines) write(line + "\n");
  const prompts =
    io.prompts ?? (io.isTTY ? createPromptDriver(process.stdin, write, io.env) : undefined);
  const lines = prompts ? undefined : createInterface({ input: process.stdin, terminal: false });
  const answers: string[] = [];
  const input = lines?.[Symbol.asyncIterator]();
  async function read(label: string) {
    write(label + " ");
    const next = await input!.next();
    if (next.done) throw new SetupCancelledError();
    return next.value.trim();
  }
  try {
    for (const field of form.fields) {
      const { label, defaultValue } = field;
      answers.push(
        prompts
          ? await prompts.text(label, { defaultValue })
          : (await read(label + (defaultValue ? " [" + defaultValue + "]" : ""))) ||
              defaultValue ||
              "",
      );
    }
    const confirmed = prompts
      ? await prompts.confirm(form.confirm, false)
      : /^(y|yes)$/i.test(await read(form.confirm + " [y/N]"));
    if (!confirmed) throw new SetupCancelledError();
    const data = invoke({ ...request, answers, revision: form.revision }) as {
      message: string;
      status: string;
    };
    if (!clean(data?.message) || !clean(data.status)) throw invalid;
    return { data: { status: data.status, message: data.message }, text: data.message + "\n" };
  } catch (error) {
    if (error instanceof SetupCancelledError)
      return { data: { status: "cancelled" }, text: "Setup cancelled.\n" };
    throw error;
  } finally {
    lines?.close();
  }
}
