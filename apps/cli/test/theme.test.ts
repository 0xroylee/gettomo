import { describe, expect, test } from "bun:test";
import {
  ansi16Palette,
  ColorFlagError,
  formatElapsed,
  inline,
  parseColorFlag,
  plainTheme,
  resolveTheme,
  sanitizeTerminalText,
  statusTone,
  truecolorPalette,
} from "../src/theme.ts";

describe("parseColorFlag", () => {
  test("accepts auto, always, never, and undefined", () => {
    expect(parseColorFlag(undefined)).toBeUndefined();
    expect(parseColorFlag("auto")).toBe("auto");
    expect(parseColorFlag("always")).toBe("always");
    expect(parseColorFlag("never")).toBe("never");
  });

  test.each(["", "rainbow", "true", "1", "AUTO"])("rejects %p", (invalid) => {
    expect(() => parseColorFlag(invalid)).toThrow(ColorFlagError);
    expect(() => parseColorFlag(invalid)).toThrow("option --color must be auto, always or never");
  });
});

describe("resolveTheme", () => {
  test("defaults to plain non-rich output when piped with clean env", () => {
    const theme = resolveTheme({ env: {}, isTTY: false });
    expect(theme.rich).toBe(false);
    expect(theme.color).toBe(false);
    expect(theme.depth).toBe("none");
    expect(theme.motion).toBe(false);
    expect(theme.paint("signal", "hello")).toBe("hello");
    expect(theme.paintMany(["bold", "iris"], "pair AB1234")).toBe("pair AB1234");
  });

  test("enables ansi16 on TTY without COLORTERM and truecolor with COLORTERM=truecolor or 24bit", () => {
    const ansi = resolveTheme({ env: {}, isTTY: true });
    expect(ansi.rich).toBe(true);
    expect(ansi.color).toBe(true);
    expect(ansi.depth).toBe("ansi16");
    expect(ansi.motion).toBe(true);
    expect(ansi.paint("signal", "warn")).toBe(`${ansi16Palette.signal}warn${ansi16Palette.reset}`);

    for (const colorterm of ["truecolor", "24bit", "TRUECOLOR"]) {
      const tc = resolveTheme({ env: { COLORTERM: colorterm }, isTTY: true });
      expect(tc.depth).toBe("truecolor");
      expect(tc.paint("lens", "ok")).toBe(`${truecolorPalette.lens}ok${truecolorPalette.reset}`);
      expect(tc.paintMany(["bold", "iris"], "pair AB1234")).toBe(
        `${truecolorPalette.bold}${truecolorPalette.iris}pair AB1234${truecolorPalette.reset}`,
      );
    }
  });

  test("honors precedence: json > flag > NO_COLOR > TERM=dumb > FORCE_COLOR > isTTY", () => {
    // --json wins over everything including --color always and TTY
    const jsonTheme = resolveTheme({
      env: { FORCE_COLOR: "3", COLORTERM: "truecolor" },
      isTTY: true,
      flag: "always",
      json: true,
    });
    expect(jsonTheme.rich).toBe(false);
    expect(jsonTheme.color).toBe(false);
    expect(jsonTheme.depth).toBe("none");
    expect(jsonTheme.motion).toBe(false);

    // --color never disables color even on TTY, while keeping rich TTY hierarchy
    const neverTty = resolveTheme({
      env: { FORCE_COLOR: "3", COLORTERM: "truecolor" },
      isTTY: true,
      flag: "never",
    });
    expect(neverTty.rich).toBe(true);
    expect(neverTty.color).toBe(false);
    expect(neverTty.depth).toBe("none");
    expect(neverTty.motion).toBe(false);

    // --color always forces rich + color even when piped and NO_COLOR=1, without motion
    const alwaysPipe = resolveTheme({
      env: { NO_COLOR: "1", TERM: "dumb" },
      isTTY: false,
      flag: "always",
    });
    expect(alwaysPipe.rich).toBe(true);
    expect(alwaysPipe.color).toBe(true);
    expect(alwaysPipe.depth).toBe("ansi16");
    expect(alwaysPipe.motion).toBe(false);

    // Non-empty NO_COLOR disables color on TTY while keeping rich layout; empty NO_COLOR is ignored
    const noColorTty = resolveTheme({
      env: { NO_COLOR: "1", FORCE_COLOR: "1" },
      isTTY: true,
    });
    expect(noColorTty.rich).toBe(true);
    expect(noColorTty.color).toBe(false);
    expect(noColorTty.motion).toBe(false);

    const emptyNoColor = resolveTheme({
      env: { NO_COLOR: "" },
      isTTY: true,
    });
    expect(emptyNoColor.color).toBe(true);

    // TERM=dumb disables color on TTY unless --color always
    const dumbTty = resolveTheme({
      env: { TERM: "DUMB", FORCE_COLOR: "1" },
      isTTY: true,
    });
    expect(dumbTty.rich).toBe(true);
    expect(dumbTty.color).toBe(false);

    // FORCE_COLOR forces color when piped (except 0/false/empty), and FORCE_COLOR=3 picks truecolor
    const forcePipe = resolveTheme({ env: { FORCE_COLOR: "1" }, isTTY: false });
    expect(forcePipe.rich).toBe(false);
    expect(forcePipe.color).toBe(true);
    expect(forcePipe.depth).toBe("ansi16");
    expect(forcePipe.motion).toBe(false);

    const force3Pipe = resolveTheme({ env: { FORCE_COLOR: "3" }, isTTY: false });
    expect(force3Pipe.color).toBe(true);
    expect(force3Pipe.depth).toBe("truecolor");

    for (const disabled of ["0", "false"]) {
      const forcedOff = resolveTheme({ env: { FORCE_COLOR: disabled }, isTTY: true });
      expect(forcedOff.color).toBe(false);
    }
  });

  test("returns empty strings unchanged and exposes plainTheme singleton", () => {
    const tc = resolveTheme({ env: { COLORTERM: "truecolor" }, isTTY: true });
    expect(tc.paint("signal", "")).toBe("");
    expect(tc.paintMany([], "keep")).toBe("keep");
    expect(plainTheme.paint("forge", "err")).toBe("err");
    expect(plainTheme.paintMany(["bold", "forge"], "err")).toBe("err");
  });
});

describe("statusTone", () => {
  test("maps status vocabulary to semantic tones", () => {
    for (const s of ["completed", "delivered", "ready", "ok", "active", "sent", "reconnected"]) {
      expect(statusTone(s)).toBe("lens");
    }
    for (const s of [
      "running",
      "dispatching",
      "sending",
      "starting",
      "waiting",
      "needs-attention",
      "permission",
      "uncertain",
      "stalled",
    ]) {
      expect(statusTone(s)).toBe("signal");
    }
    for (const s of [
      "failed",
      "blocked",
      "rejected",
      "error",
      "disconnected",
      "unavailable",
      "UNREADABLE",
      "unreadable",
      "UNREADABLE: corrupt yaml",
    ]) {
      expect(statusTone(s)).toBe("forge");
    }
    for (const s of ["queued", "cancelled", "disabled", "idle", "closed", "-", "—"]) {
      expect(statusTone(s)).toBe("dim");
    }
    expect(statusTone("custom-unknown")).toBeUndefined();
  });
});

describe("sanitizeTerminalText and inline", () => {
  test("strips CSI, 8-bit C1, unterminated OSC 52, DCS tmux passthrough, CR spoofing, and BiDi overrides", () => {
    expect(sanitizeTerminalText("hello\r\nworld\tindent")).toBe("hello\nworld\tindent");
    expect(sanitizeTerminalText("\x1b[31mred\x1b[0m and \x9b32m8bit\x9b0m")).toBe("red and 8bit");
    expect(sanitizeTerminalText("clip\x1b]52;c;ZHVtYg==\x07safe")).toBe("clipsafe");
    expect(sanitizeTerminalText("unterminated\x1b]52;c;ZHVtYg==")).toBe("unterminated");
    expect(sanitizeTerminalText("line1\x1b]52;c;ZHVtYg==\nline2")).toBe("line1\nline2");
    expect(sanitizeTerminalText("before\x1bPtmux;\x1b\x1b]52;c;ZHVtYg==\x07\x1b\\after")).toBe(
      "beforeafter",
    );
    expect(sanitizeTerminalText("spoof\roverwrite\x00\x07\x1bc")).toBe("spoofoverwrite");
    expect(sanitizeTerminalText("rtl\u202eevil\u202c\u2066iso\u2069")).toBe("rtleviliso");
    expect(inline("multi\nline\ttext\x1b[2J")).toBe("multi line text");
  });
});

describe("formatElapsed", () => {
  test("formats seconds, minutes, and hours compactly", () => {
    expect(formatElapsed(-500)).toBe("0s");
    expect(formatElapsed(0)).toBe("0s");
    expect(formatElapsed(14_250)).toBe("14s");
    expect(formatElapsed(66_000)).toBe("1m 6s");
    expect(formatElapsed(3_723_000)).toBe("1h 2m 3s");
  });
});
