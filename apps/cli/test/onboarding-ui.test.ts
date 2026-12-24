import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { createPromptDriver, SetupCancelledError } from "../src/index.ts";
import type { ColorFlag } from "../src/theme.ts";

function terminal(
  raw = false,
  env: Readonly<Record<string, string | undefined>> = {},
  colorFlag?: ColorFlag,
) {
  const stdin = Object.assign(new EventEmitter(), {
    isRaw: raw,
    paused: true,
    setRawMode(value: boolean) {
      this.isRaw = value;
    },
    pause() {
      this.paused = true;
    },
    resume() {
      this.paused = false;
    },
  });
  let output = "";
  return {
    stdin,
    prompts: createPromptDriver(
      stdin,
      (text) => {
        output += text;
      },
      env,
      colorFlag,
    ),
    output: () => output,
    send: (input: string) => stdin.emit("data", Buffer.from(input)),
  };
}
const choices = [
  { label: "First", value: 1 },
  { label: "Second", value: 2 },
  { label: "Third", value: 3 },
];

test("select accepts split ANSI input, arrows and vim keys", async () => {
  const t = terminal();
  const answer = t.prompts.select("Runtime", choices);
  t.send("\x1b[");
  t.send("B");
  t.send("j\x1b");
  t.send("[A\r");
  expect(await answer).toBe(2);
  expect(t.output()).toContain("Runtime · Second");
});

test("multiSelect supports zero and multiple checked rows", async () => {
  const t = terminal();
  const answer = t.prompts.multiSelect("Channels", choices);
  t.send(" \x1b[Bj \r");
  expect(await answer).toEqual([1, 3]);
  expect(t.output()).toContain("◼");
  expect(t.output()).toContain("◻");
  const empty = t.prompts.multiSelect("Channels", choices);
  t.send("\r");
  expect(await empty).toEqual([]);
});

test("text retries validation with ▲/└ forge cap and supports backspace, Ctrl+U and a default", async () => {
  const t = terminal(false, { COLORTERM: "truecolor" });
  const answer = t.prompts.text("Name", {
    defaultValue: "valid",
    validate: (value) => (value === "valid" ? undefined : "Try again"),
  });
  expect(t.output()).toContain("Enter confirms · Ctrl+U clears · Ctrl+C cancels");
  t.send("bad\r");
  t.send("\x15validx\x7f\r");
  expect(await answer).toBe("valid");
  expect(t.output()).toContain("\x1b[38;2;255;106;68m▲  Name\x1b[0m");
  expect(t.output()).toContain("\x1b[38;2;255;106;68m└  Try again\x1b[0m");
  const fallback = t.prompts.text("Name", { defaultValue: "alex" });
  t.send("\r");
  expect(await fallback).toBe("alex");
});

test("masked bracketed paste and environment reuse never echo token bytes", async () => {
  const secret = "private_fixture_123";
  const t = terminal(false, { TOKEN: "saved_fixture_456" });
  const reused = t.prompts.secret("TOKEN");
  t.send("\r");
  expect(await reused).toBe("saved_fixture_456");
  const answer = t.prompts.secret("TOKEN");
  t.send("j\r");
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  t.send("\x1b[20");
  t.send("0~" + secret + "\x1b[201~\r");
  expect(await answer).toBe(secret);
  expect(t.output()).toContain("•••••••• (" + secret.length + " chars)");
  expect(t.output()).not.toContain(secret);
  expect(t.output()).not.toContain("saved_fixture_456");
});

test.each([false, true])("Ctrl+C restores raw state (%p), listeners, and cursor", async (raw) => {
  const t = terminal(raw);
  const prior = process.listenerCount("exit");
  const result = t.prompts.confirm("Start daemon?", true);
  expect(t.stdin.isRaw).toBe(true);
  expect(t.stdin.paused).toBe(false);
  t.send("\x03");
  await expect(result).rejects.toBeInstanceOf(SetupCancelledError);
  expect(t.stdin.isRaw).toBe(raw);
  expect(t.stdin.paused).toBe(true);
  expect(t.stdin.listenerCount("data")).toBe(0);
  expect(process.listenerCount("exit")).toBe(prior);
  expect(t.output()).toContain("\x1b[?25h");
});

test("confirm supports arrow keys and immediate y/n answers", async () => {
  const t = terminal();
  const answer = t.prompts.confirm("Start daemon?", true);
  t.send("\x1b[C\r");
  expect(await answer).toBe(false);
  const yes = t.prompts.confirm("Replace pairing?", false, { destructive: true });
  t.send("y");
  expect(await yes).toBe(true);
  expect(t.output()).toContain("[y/N]");
});

test("long menus render a bounded 10-row sliding viewport window", async () => {
  const t = terminal();
  const many = Array.from({ length: 25 }, (_, i) => ({ label: `Item ${i + 1}`, value: i + 1 }));
  const answer = t.prompts.select("Model", many);
  expect(t.output()).toContain("↓ 15 more below");
  expect(t.output()).not.toContain("Item 15");
  t.send("j".repeat(12) + "\r");
  expect(await answer).toBe(13);
  expect(t.output()).toContain("↑ ");
  expect(t.output()).toContain("Model · Item 13");
});

test("described menus show six choices, dimmed │ rail, shortcut footer, and clear all 16 physical rows on settle", async () => {
  const t = terminal(false, { COLORTERM: "truecolor" });
  const items = Array.from({ length: 25 }, (_, i) => ({
    label: "Item " + (i + 1),
    description: "Details " + (i + 1),
    value: i,
  }));
  const answer = t.prompts.select("Choose", items, { description: "Prompt details" });
  const output = t.output();
  expect(output).toContain("\x1b[2m│\x1b[0m  \x1b[2mPrompt details\x1b[0m");
  expect(output).toContain("\x1b[2m│\x1b[0m    \x1b[2mDetails 6\x1b[0m");
  expect(output).toContain("↓ 19 more below");
  expect(output).toContain("↑/↓ move · Enter selects");
  expect(output).not.toContain("Item 7");
  t.send("\r");
  expect(await answer).toBe(0);
  expect(t.output().split("\x1b[16A\r\x1b[J")[1]).toBe(
    "\x1b[38;2;117;226;193m✓\x1b[0m  Choose · Item 1\n",
  );
});

test("secret label changes the widget while preserving the environment key", async () => {
  const t = terminal(false, { SLACK_BOT_TOKEN: "xoxb-private", Credentials: "wrong" });
  const answer = t.prompts.secret("SLACK_BOT_TOKEN", {
    label: "Credentials",
    description: "Paste a bot token",
  });
  expect(t.output()).toContain("◆  Credentials");
  expect(t.output()).toContain("Reuse SLACK_BOT_TOKEN from environment");
  t.send("\r");
  expect(await answer).toBe("xoxb-private");
  expect(t.output()).toContain("Credentials · Reuse SLACK_BOT_TOKEN from environment");
  expect(t.output()).not.toContain("xoxb-private");
});

test.each(["\r", "\x1b", "\x03", "success", "timeout"])(
  "pairing wait restores input and clears the display on %p",
  async (end) => {
    const t = terminal();
    let signal: AbortSignal | undefined;
    const result = Promise.withResolvers<string | null>();
    const waiting = t.prompts.wait!(
      "Verify owner",
      (value) => {
        signal = value;
        return result.promise;
      },
      { description: "Send pair AB1234" },
    );
    const before = t.output();
    t.send("\x1b");
    t.send("[A\x1b[1;5B\x1b[200~\r\x1b[201~");
    expect(t.output()).toBe(before);
    if (end === "success" || end === "timeout") result.resolve(end === "success" ? "UOWNER" : null);
    else t.send(end);
    if (end === "\x03") await expect(waiting).rejects.toBeInstanceOf(SetupCancelledError);
    else expect(await waiting).toBe(end === "success" ? "UOWNER" : null);
    expect(signal?.aborted).toBe(true);
    expect(t.stdin.isRaw).toBe(false);
    expect(t.stdin.paused).toBe(true);
    expect(t.stdin.listenerCount("data")).toBe(0);
    expect(t.stdin.listenerCount("end")).toBe(0);
    expect(t.output()).toEndWith("\x1b[3A\r\x1b[J");
    const next = t.prompts.text("Owner ID");
    t.send("UOWNER\r");
    expect(await next).toBe("UOWNER");
  },
);

test.each([
  ["\r777\r", "", "777"],
  ["\r\n777\r", "", "777"],
  ["\x1bUOWNER", "\r", "UOWNER"],
])("wait passes buffered %p into the following owner prompt", async (chunk, finish, expected) => {
  const t = terminal();
  const waiting = t.prompts.wait!("Verify owner", () => new Promise(() => {}));
  t.send(chunk);
  expect(await waiting).toBeNull();
  const owner = t.prompts.text("Owner ID");
  if (finish) t.send(finish);
  expect(await owner).toBe(expected);
});

test("waiting updates its description only at readiness, highlights pair code in bold iris, and keeps input active", async () => {
  const t = terminal(false, { COLORTERM: "truecolor" });
  const result = Promise.withResolvers<string>();
  let onReady: (() => void) | undefined;
  const waiting = t.prompts.wait!(
    "Verify owner",
    (_signal, ready) => {
      onReady = ready;
      return result.promise;
    },
    { description: "Connecting", readyDescription: 'Send "pair A2B3C4" now.' },
  );
  expect(t.output()).toContain("Connecting");
  expect(t.output()).not.toContain("pair A2B3C4");
  onReady!();
  expect(t.output()).toContain("\x1b[3A\r\x1b[J");
  expect(t.output()).toContain("\x1b[1m\x1b[38;2;183;152;255mpair A2B3C4\x1b[0m");
  expect(Bun.stripANSI(t.output())).toContain('Send "pair A2B3C4" now.');
  t.send("\r");
  expect(await waiting).toBeNull();
});

test("prompt driver respects ANSI-16 default, TrueColor COLORTERM, NO_COLOR, and --color never", async () => {
  const ansi = terminal();
  const a1 = ansi.prompts.confirm("Confirm?", true);
  expect(ansi.output()).toContain("\x1b[33m◆  Confirm? [Y/n]\x1b[0m");
  expect(ansi.output()).toContain("←/→ or y/n · Enter confirms");
  ansi.send("y");
  expect(await a1).toBe(true);
  expect(ansi.output()).toContain("\x1b[32m✓\x1b[0m  Confirm? [Y/n] · Yes");

  const noColor = terminal(false, { NO_COLOR: "1", COLORTERM: "truecolor" });
  const a2 = noColor.prompts.select("Pick", choices);
  // oxlint-disable-next-line no-control-regex -- Assert zero ANSI SGR color sequences.
  const sgrPattern = /\x1b\[\d+(?:;\d+)*m/;
  expect(noColor.output()).not.toMatch(sgrPattern);
  expect(noColor.output()).toContain("◆  Pick\n│  › First");
  noColor.send("\r");
  expect(await a2).toBe(1);
  expect(noColor.output()).not.toMatch(sgrPattern);

  const flagNever = terminal(false, { FORCE_COLOR: "3", COLORTERM: "truecolor" }, "never");
  const a3 = flagNever.prompts.wait!("Verify owner", () => Promise.resolve("U1"), {
    description: 'Send "pair ZX9876" now.',
  });
  expect(await a3).toBe("U1");
  expect(flagNever.output()).not.toMatch(sgrPattern);
  expect(flagNever.output()).toContain('│  Send "pair ZX9876" now.');
});

test("Ctrl+C clears buffered text before the next prompt", async () => {
  const t = terminal();
  const waiting = t.prompts.wait!("Verify owner", () => new Promise(() => {}));
  t.send("\x03discard-this\r");
  await expect(waiting).rejects.toBeInstanceOf(SetupCancelledError);
  const owner = t.prompts.text("Owner ID");
  t.send("UOWNER\r");
  expect(await owner).toBe("UOWNER");
  expect(t.output()).not.toContain("discard-this");
});

test("confirmation discards the Enter pressed after an immediate answer", async () => {
  const t = terminal();
  const browser = t.prompts.confirm("Open browser?", true);
  t.send("n\r");
  expect(await browser).toBe(false);
  const daemon = t.prompts.confirm("Background daemon", true);
  expect(t.stdin.paused).toBe(false);
  expect(t.output()).not.toContain("Background daemon [Y/n] · Yes");
  t.send("n");
  expect(await daemon).toBe(false);
});

test("application-cursor keys navigate menus and confirmations", async () => {
  const t = terminal();
  const menu = t.prompts.select("Select", choices);
  t.send("\x1bOB\x1bOB");
  t.send("\x1bO");
  t.send("A\r");
  expect(await menu).toBe(2);
  const confirm = t.prompts.confirm("Confirm", false);
  t.send("\x1bOD\x1bOC");
  t.send("\x1b");
  t.send("OD\r");
  expect(await confirm).toBe(true);
});

test("waiting ignores complete and split application-cursor keys", async () => {
  const t = terminal();
  const match = Promise.withResolvers<string>();
  const waiting = t.prompts.wait!("Verify owner", () => match.promise);
  for (const chunk of ["\x1bOA", "\x1b", "OA", "\x1bO", "A"]) t.send(chunk);
  match.resolve("UOWNER");
  expect(await waiting).toBe("UOWNER");
});

test("only the immediate Owner ID prompt consumes the wait handoff", async () => {
  const t = terminal();
  const waiting = t.prompts.wait!("Verify owner", () => new Promise(() => {}));
  t.send("\rdiscard-this\r");
  expect(await waiting).toBeNull();
  const menu = t.prompts.select("Choose", choices);
  await Promise.resolve();
  t.send("\x1bOB\r");
  expect(await menu).toBe(2);
  const owner = t.prompts.text("Owner ID");
  t.send("UOWNER\r");
  expect(await owner).toBe("UOWNER");
  expect(t.output()).not.toContain("discard-this");
});
