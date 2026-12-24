import { StringDecoder } from "node:string_decoder";
import { badge, type ColorFlag, inline, rail, resolveTheme, type Theme } from "./theme.ts";

export interface Choice<T> {
  readonly label: string;
  readonly value: T;
  readonly description?: string | undefined;
  readonly status?: { label: string; available: boolean } | undefined;
}
export interface PromptOptions {
  readonly description?: string | undefined;
}
export interface TextOptions extends PromptOptions {
  readonly label?: string | undefined;
  readonly defaultValue?: string | undefined;
  readonly validate?: ((value: string) => string | undefined) | undefined;
}
export interface ConfirmOptions extends PromptOptions {
  readonly destructive?: boolean | undefined;
}
interface WaitOptions extends PromptOptions {
  readonly hint?: string | undefined;
  readonly readyDescription?: string | undefined;
}
export interface PromptDriver {
  select<T>(label: string, choices: readonly Choice<T>[], options?: PromptOptions): Promise<T>;
  multiSelect<T>(
    label: string,
    choices: readonly Choice<T>[],
    options?: PromptOptions,
  ): Promise<T[]>;
  text(label: string, options?: TextOptions): Promise<string>;
  secret(variable: string, options?: TextOptions): Promise<string>;
  confirm(label: string, defaultValue: boolean, options?: ConfirmOptions): Promise<boolean>;
  wait?<T>(
    label: string,
    task: (signal: AbortSignal, ready: () => void) => Promise<T | null>,
    options?: WaitOptions,
  ): Promise<T | null>;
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
const inputBuffer = () => ({ pending: "", pasted: false, decoder: new StringDecoder("utf8") });
// CSI includes arrows, modified arrows, and bracketed paste markers.
// oxlint-disable-next-line no-control-regex -- Parse terminal control sequences.
const csi = /^\x1b\[[0-?]*[ -/]*[@-~]/;
// oxlint-disable-next-line no-control-regex -- Keep split CSI sequences until their final byte.
const partialCsi = /^\x1b\[[0-?]*[ -/]*$/;
// oxlint-disable-next-line no-control-regex -- Recognize application-cursor keys.
const ss3Cursor = /^\x1bO([ABCD])/;

const pairCodeRx = /\bpair [A-Z0-9]{6}\b/g;

const formatWaitDescription = (theme: Theme, description: string): string => {
  const clean = inline(description);
  let cursor = 0;
  let result = "";
  for (const match of clean.matchAll(pairCodeRx)) {
    const start = match.index ?? 0;
    if (start > cursor) result += theme.paint("dim", clean.slice(cursor, start));
    result += theme.paintMany(["bold", "iris"], match[0]);
    cursor = start + match[0].length;
  }
  if (cursor === 0) return theme.paint("dim", clean);
  if (cursor < clean.length) result += theme.paint("dim", clean.slice(cursor));
  return result;
};

async function withRawStdin<T>(
  stdin: RawInput,
  write: (text: string) => void,
  carry: ReturnType<typeof inputBuffer>,
  handle: (input: Input, done: (value: T) => void) => void,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const wasRaw = stdin.isRaw ?? false;
  const restore = () => {
    try {
      stdin.setRawMode(wasRaw);
    } finally {
      stdin.pause();
      write("\x1b[?2004l\x1b[?25h");
    }
  };
  let active = true;
  let listener: ((data: Buffer | string) => void) | undefined;
  let escapeTimer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  let end: (() => void) | undefined;
  process.on("exit", restore);
  try {
    stdin.setRawMode(true);
    write("\x1b[?25l\x1b[?2004h");
    return await new Promise<T>((resolve, reject) => {
      const fail = (error: unknown) => {
        active = false;
        if (error instanceof SetupCancelledError) Object.assign(carry, inputBuffer());
        reject(error);
      };
      end = () => fail(new SetupCancelledError());
      abort = () => fail(signal?.reason);
      signal?.addEventListener("abort", abort, { once: true });
      const done = (value: T) => {
        active = false;
        resolve(value);
      };
      listener = (data) => {
        clearTimeout(escapeTimer);
        carry.pending += typeof data === "string" ? data : carry.decoder.write(data);
        try {
          while (carry.pending.length) {
            if (!active) break;
            const { pending, pasted } = carry;
            if (pending.startsWith("\x03")) throw new SetupCancelledError();
            // Esc alone is ambiguous until a possible split sequence has had time to arrive.
            if (pending === "\x1b") {
              escapeTimer = setTimeout(() => {
                carry.pending = "";
                if (active) handle({ key: "\x1b", pasted }, done);
              }, 35);
              return;
            }
            if (pending === "\x1bO" || partialCsi.test(pending)) return;
            const applicationCursor = ss3Cursor.exec(pending);
            const sequence =
              applicationCursor?.[0] ??
              csi.exec(pending)?.[0] ??
              String.fromCodePoint(pending.codePointAt(0)!);
            const key = applicationCursor ? "\x1b[" + applicationCursor[1] : sequence;
            carry.pending = pending.slice(sequence.length);
            if (key === "\x1b[200~") carry.pasted = true;
            else if (key === "\x1b[201~") carry.pasted = false;
            else handle({ key, pasted }, done);
          }
        } catch (error) {
          fail(error);
        }
      };
      stdin.on("data", listener);
      stdin.on("end", end);
      listener("");
      if (active) stdin.resume();
    });
  } finally {
    clearTimeout(escapeTimer);
    if (abort) signal?.removeEventListener("abort", abort);
    if (listener) stdin.off("data", listener);
    if (end) stdin.off("end", end);
    process.off("exit", restore);
    restore();
  }
}

interface WidgetChrome extends ConfirmOptions {
  readonly error?: (() => string | undefined) | undefined;
}

export function createPromptDriver(
  stdin: RawInput,
  write: (text: string) => void,
  env: Readonly<Record<string, string | undefined>>,
  colorFlag?: ColorFlag,
): PromptDriver {
  const theme = resolveTheme({ env, isTTY: true, flag: colorFlag });
  const bar = rail(theme);
  let waitCarry: ReturnType<typeof inputBuffer> | undefined;

  async function widget<T>(
    label: string,
    body: () => string[],
    input: (input: Input) => { value: T; display?: string } | undefined,
    options: WidgetChrome = {},
    useWaitCarry = false,
  ): Promise<T> {
    const carry = (useWaitCarry ? waitCarry : undefined) ?? inputBuffer();
    waitCarry = undefined;
    let rows = 0;
    const clear = () => {
      if (rows) write(`\x1b[${rows}A\r\x1b[J`);
    };
    const render = () => {
      clear();
      const validationError = options.error?.();
      const header = validationError
        ? theme.paint("forge", "▲  " + inline(label))
        : theme.paint(options.destructive ? "forge" : "signal", "◆  " + inline(label));
      const lines = [
        header,
        ...(options.description
          ? [`${bar}  ${theme.paint("dim", inline(options.description))}`]
          : []),
        ...body().map((line) => `${bar}  ${line}`),
        ...(validationError ? [theme.paint("forge", "└  " + inline(validationError))] : []),
      ];
      rows = lines.length;
      write(lines.join("\n") + "\n");
    };
    render();
    try {
      const result = await withRawStdin<NonNullable<ReturnType<typeof input>>>(
        stdin,
        write,
        carry,
        (key, done) => {
          const answer = input(key);
          if (answer) done(answer);
          else render();
        },
      );
      clear();
      write(
        theme.paint("lens", "✓") +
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

  function menu<T>(
    label: string,
    choices: readonly Choice<T>[],
    multiple: true,
    options?: PromptOptions,
  ): Promise<T[]>;
  function menu<T>(
    label: string,
    choices: readonly Choice<T>[],
    multiple: false,
    options?: PromptOptions,
  ): Promise<T>;
  function menu<T>(
    label: string,
    choices: readonly Choice<T>[],
    multiple: boolean,
    options?: PromptOptions,
  ): Promise<T | T[]> {
    if (!choices.length) {
      waitCarry = undefined;
      if (multiple) return Promise.resolve([]);
      throw new Error("A selection needs at least one option.");
    }
    let index = 0;
    const checked = new Set<number>();
    const pageSize = choices.some((c) => Boolean(c.description)) ? 6 : 10;
    return widget<T | T[]>(
      label,
      () => {
        const start =
          choices.length <= pageSize
            ? 0
            : Math.max(0, Math.min(index - Math.floor(pageSize / 2), choices.length - pageSize));
        const end = Math.min(choices.length, start + pageSize);
        return [
          ...(start > 0 ? [theme.paint("dim", "  ↑ " + start + " more above")] : []),
          ...choices
            .slice(start, end)
            .flatMap((choice, offset) => [
              (index === start + offset ? theme.paint("iris", "› ") : "  ") +
                (multiple ? (checked.has(start + offset) ? "◼ " : "◻ ") : "") +
                inline(choice.label) +
                (choice.status
                  ? " " + badge(choice.status.label, choice.status.available, theme)
                  : ""),
              ...(choice.description
                ? ["  " + (multiple ? "  " : "") + theme.paint("dim", inline(choice.description))]
                : []),
            ]),
          ...(end < choices.length
            ? [theme.paint("dim", "  ↓ " + (choices.length - end) + " more below")]
            : []),
          theme.paint(
            "dim",
            multiple ? "Space toggles · Enter confirms" : "↑/↓ move · Enter selects",
          ),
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
      options,
    );
  }

  function entry(label: string, options: TextOptions, secret: boolean) {
    let value = "";
    let error: string | undefined;
    const masked = () => (value.length ? "•••••••• (" + [...value].length + " chars)" : "");
    return widget(
      label,
      () => [
        secret ? masked() : value || theme.paint("dim", inline(options.defaultValue ?? "")),
        theme.paint("dim", "Enter confirms · Ctrl+U clears · Ctrl+C cancels"),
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
      { ...options, error: () => error },
      !secret && label === "Owner ID",
    );
  }

  return {
    select: (label, choices, options) => menu(label, choices, false, options),
    multiSelect: (label, choices, options) => menu(label, choices, true, options),
    text: (label, options = {}) => entry(label, options, false),
    secret: async (variable, options = {}) => {
      waitCarry = undefined;
      const label = options.label ?? variable;
      const existing = env[variable];
      if (
        existing &&
        !options.validate?.(existing) &&
        (await menu(
          label,
          [
            { label: "Reuse " + variable + " from environment", value: true },
            { label: "Enter a new token", value: false },
          ],
          false,
          options,
        ))
      )
        return existing;
      return entry(label, options, true);
    },
    confirm: (label, defaultValue, options) => {
      let selected = defaultValue;
      return widget(
        label + (defaultValue ? " [Y/n]" : " [y/N]"),
        () => [
          theme.paint("iris", "› ") + (selected ? "Yes" : "No"),
          theme.paint("dim", "←/→ or y/n · Enter confirms"),
        ],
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
        options,
      );
    },
    async wait(label, task, options = {}) {
      waitCarry = undefined;
      const carry = inputBuffer();
      const skipped = Symbol("manual owner entry");
      const controller = new AbortController();
      let rows = 0;
      const clear = () => {
        if (rows) write(`\x1b[${rows}A\r\x1b[J`);
      };
      const render = (description: string | undefined) => {
        clear();
        const lines = [
          theme.paint("signal", "◆  " + inline(label)),
          ...(description ? [`${bar}  ${formatWaitDescription(theme, description)}`] : []),
          `${bar}  ${theme.paint(
            "dim",
            inline(options.hint ?? "Press Enter or Esc to enter ID manually · Ctrl+C cancels"),
          )}`,
        ];
        rows = lines.length;
        write(lines.join("\n") + "\n");
      };
      render(options.description);
      const input = withRawStdin<typeof skipped>(
        stdin,
        write,
        carry,
        ({ key, pasted }, done) => {
          if (pasted || !["\r", "\n", "\x1b"].includes(key)) return;
          if (key === "\r" && carry.pending.startsWith("\n"))
            carry.pending = carry.pending.slice(1);
          done(skipped);
        },
        controller.signal,
      );
      try {
        const result = await Promise.race([
          input,
          task(controller.signal, () => {
            if (!controller.signal.aborted && options.readyDescription)
              render(options.readyDescription);
          }),
        ]);
        if (result !== skipped) return result;
        waitCarry = carry;
        return null;
      } finally {
        controller.abort();
        await input.catch(() => {});
        clear();
      }
    },
  };
}
