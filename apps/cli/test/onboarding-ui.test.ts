import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { createPromptDriver, SetupCancelledError } from "../src/index.ts";

function terminal(raw = false, env = {}) {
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
  t.send("j\x1b[A\r");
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

test("text retries validation and supports backspace, Ctrl+U and a default", async () => {
  const t = terminal();
  const answer = t.prompts.text("Name", {
    defaultValue: "valid",
    validate: (value) => (value === "valid" ? undefined : "Try again"),
  });
  t.send("bad\r");
  t.send("\x15validx\x7f\r");
  expect(await answer).toBe("valid");
  expect(t.output()).toContain("\x1b[38;2;255;106;68mTry again");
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
