import { StringDecoder } from "node:string_decoder";
import { badge, inline, paint } from "./theme.ts";

export interface Choice<T> {
  readonly label: string;
  readonly value: T;
  readonly status?: { label: string; available: boolean };
}
interface TextOptions {
  readonly defaultValue?: string | undefined;
  readonly validate?: (value: string) => string | undefined;
}
export interface PromptDriver {
  select<T>(label: string, choices: readonly Choice<T>[]): Promise<T>;
  multiSelect<T>(label: string, choices: readonly Choice<T>[]): Promise<T[]>;
  text(label: string, options?: TextOptions): Promise<string>;
  secret(variable: string, options?: TextOptions): Promise<string>;
  confirm(
    label: string,
    defaultValue: boolean,
    options?: { destructive?: boolean },
  ): Promise<boolean>;
}

export class SetupCancelledError extends Error {}

interface RawInput {
  readonly isRaw?: boolean;
  setRawMode(raw: boolean): unknown;
  resume(): unknown;
  pause(): unknown;
  on(event: "data", listener: (data: Buffer | string) => void): unknown;
  off(event: "data", listener: (data: Buffer | string) => void): unknown;
  on(event: "end", listener: () => void): unknown;
  off(event: "end", listener: () => void): unknown;
}

type Input = { readonly key: string; readonly pasted?: boolean };
const controls = ["\x1b[A", "\x1b[B", "\x1b[C", "\x1b[D", "\x1b[200~", "\x1b[201~"];

export async function withRawStdin<T>(
  stdin: RawInput,
  write: (text: string) => void,
  handle: (input: Input, done: (value: T) => void) => void,
): Promise<T> {
  const wasRaw = stdin.isRaw ?? false;
  const restore = () => {
    try {
      stdin.setRawMode(wasRaw);
    } finally {
      stdin.pause();
      write("\x1b[?2004l\x1b[?25h");
    }
  };
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let pasted = false;
  let active = true;
  let listener: ((data: Buffer | string) => void) | undefined;
  let end: (() => void) | undefined;
  process.on("exit", restore);
  try {
    stdin.setRawMode(true);
    write("\x1b[?25l\x1b[?2004h");
    return await new Promise<T>((resolve, reject) => {
      end = () => reject(new SetupCancelledError());
      const done = (value: T) => {
        active = false;
        resolve(value);
      };
      listener = (data) => {
        pending += typeof data === "string" ? data : decoder.write(data);
        try {
          while (pending.length) {
            if (!active) break;
            if (pending.startsWith("\x03")) throw new SetupCancelledError();
            const control = controls.find((key) => pending.startsWith(key));
            if (!control && controls.some((key) => key.startsWith(pending))) return;
            const key = control ?? String.fromCodePoint(pending.codePointAt(0)!);
            pending = pending.slice(key.length);
            if (key === "\x1b[200~") pasted = true;
            else if (key === "\x1b[201~") pasted = false;
            else handle({ key, pasted }, done);
          }
        } catch (error) {
          active = false;
          reject(error);
        }
      };
      stdin.on("data", listener);
      stdin.on("end", end);
      stdin.resume();
    });
  } finally {
    if (listener) stdin.off("data", listener);
    if (end) stdin.off("end", end);
    process.off("exit", restore);
    restore();
  }
}

export function createPromptDriver(
  stdin: RawInput,
  write: (text: string) => void,
  env: Readonly<Record<string, string | undefined>>,
): PromptDriver {
  async function widget<T>(
    label: string,
    body: () => string[],
    input: (input: Input) => { value: T; display?: string } | undefined,
    destructive = false,
  ): Promise<T> {
    let rows = 0;
    const clear = () => {
      if (rows) write(`\x1b[${rows}A\r\x1b[J`);
    };
    const render = () => {
      clear();
      const lines = [
        paint(destructive ? "forge" : "signal", "◆  " + inline(label)),
        ...body().map((line) => "│  " + line),
      ];
      rows = lines.length;
      write(lines.join("\n") + "\n");
    };
    render();
    try {
      const result = await withRawStdin<NonNullable<ReturnType<typeof input>>>(
        stdin,
        write,
        (key, done) => {
          const answer = input(key);
          if (answer) done(answer);
          else render();
        },
      );
      clear();
      write(
        paint("lens", "✓") +
          "  " +
          inline(label) +
          (result.display ? " · " + inline(result.display) : "") +
          "\n",
      );
      return result.value;
    } catch (error) {
      clear();
      throw error;
    }
  }

  function menu<T>(label: string, choices: readonly Choice<T>[], multiple: true): Promise<T[]>;
  function menu<T>(label: string, choices: readonly Choice<T>[], multiple: false): Promise<T>;
  function menu<T>(
    label: string,
    choices: readonly Choice<T>[],
    multiple: boolean,
  ): Promise<T | T[]> {
    if (!choices.length) {
      if (multiple) return Promise.resolve([]);
      throw new Error("A selection needs at least one option.");
    }
    let index = 0;
    const checked = new Set<number>();
    const pageSize = 10;
    return widget<T | T[]>(
      label,
      () => {
        const start =
          choices.length <= pageSize
            ? 0
            : Math.max(0, Math.min(index - Math.floor(pageSize / 2), choices.length - pageSize));
        const end = Math.min(choices.length, start + pageSize);
        return [
          ...(start > 0 ? [paint("dim", "  ↑ " + start + " more above")] : []),
          ...choices
            .slice(start, end)
            .map(
              (choice, offset) =>
                (index === start + offset ? paint("iris", "› ") : "  ") +
                (multiple ? (checked.has(start + offset) ? "◼ " : "◻ ") : "") +
                inline(choice.label) +
                (choice.status ? " " + badge(choice.status.label, choice.status.available) : ""),
            ),
          ...(end < choices.length
            ? [paint("dim", "  ↓ " + (choices.length - end) + " more below")]
            : []),
          ...(multiple ? [paint("dim", "Space toggles · Enter confirms")] : []),
        ];
      },
      ({ key, pasted }) => {
        if (pasted) return undefined;
        if (key === "\x1b[A" || key === "k") index = (index + choices.length - 1) % choices.length;
        if (key === "\x1b[B" || key === "j") index = (index + 1) % choices.length;
        if (key === " " && multiple) {
          if (checked.has(index)) checked.delete(index);
          else checked.add(index);
        }
        if (key === "\r" || key === "\n") {
          const selected = choices.filter((_choice, i) => checked.has(i));
          return multiple
            ? {
                value: selected.map((choice) => choice.value),
                display: selected.map((choice) => choice.label).join(", "),
              }
            : { value: choices[index]!.value, display: choices[index]!.label };
        }
        return undefined;
      },
    );
  }

  function entry(label: string, options: TextOptions, secret: boolean) {
    let value = "";
    let error: string | undefined;
    const masked = () => (value.length ? "•••••••• (" + [...value].length + " chars)" : "");
    return widget(
      label,
      () => [
        secret ? masked() : value || paint("dim", inline(options.defaultValue ?? "")),
        ...(error ? [paint("forge", inline(error))] : []),
      ],
      ({ key, pasted }) => {
        if (!pasted && (key === "\r" || key === "\n")) {
          const answer = value || options.defaultValue || "";
          error = options.validate?.(answer);
          if (!error) return { value: answer, display: secret ? masked() : answer };
        } else if (!pasted && (key === "\x7f" || key === "\b")) {
          value = [...value].slice(0, -1).join("");
        } else if (!pasted && key === "\x15") {
          value = "";
        } else if ([...key].length === 1 && inline(key) === key) {
          value += key;
        }
        return undefined;
      },
    );
  }

  return {
    select: (label, choices) => menu(label, choices, false),
    multiSelect: (label, choices) => menu(label, choices, true),
    text: (label, options = {}) => entry(label, options, false),
    secret: async (variable, options = {}) => {
      const existing = env[variable];
      if (
        existing &&
        !options.validate?.(existing) &&
        (await menu(
          variable,
          [
            { label: "Reuse " + variable + " from environment", value: true },
            { label: "Enter a new token", value: false },
          ],
          false,
        ))
      )
        return existing;
      return entry(variable, options, true);
    },
    confirm: (label, defaultValue, { destructive = false } = {}) => {
      let selected = defaultValue;
      return widget(
        label + (defaultValue ? " [Y/n]" : " [y/N]"),
        () => [selected ? "› Yes" : "› No"],
        ({ key, pasted }) => {
          if (pasted) return undefined;
          if (key === "\x1b[D") selected = true;
          if (key === "\x1b[C") selected = false;
          if (/^[yn\r\n]$/i.test(key)) {
            const value = /^[yn]$/i.test(key) ? key.toLowerCase() === "y" : selected;
            return { value, display: value ? "Yes" : "No" };
          }
          return undefined;
        },
        destructive,
      );
    },
  };
}
