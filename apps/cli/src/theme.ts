export type ColorFlag = "auto" | "always" | "never";
export type ColorDepth = "none" | "ansi16" | "truecolor";
export type Tone = "signal" | "forge" | "iris" | "lens" | "bold" | "dim";

export interface Theme {
  readonly rich: boolean;
  readonly color: boolean;
  readonly depth: ColorDepth;
  readonly motion: boolean;
  paint(tone: Tone, text: string): string;
  paintMany(tones: ReadonlyArray<Tone>, text: string): string;
}

export interface ResolveThemeOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly isTTY?: boolean | undefined;
  readonly flag?: ColorFlag | undefined;
  readonly json?: boolean | undefined;
}

export class ColorFlagError extends Error {}

export const parseColorFlag = (value: string | undefined): ColorFlag | undefined => {
  if (value === undefined) return undefined;
  if (value === "auto" || value === "always" || value === "never") return value;
  throw new ColorFlagError("option --color must be auto, always or never");
};

export const truecolorPalette: Readonly<Record<Tone | "reset", string>> = {
  signal: "\x1b[38;2;255;204;55m",
  forge: "\x1b[38;2;255;106;68m",
  iris: "\x1b[38;2;183;152;255m",
  lens: "\x1b[38;2;117;226;193m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  reset: "\x1b[0m",
};

export const ansi16Palette: Readonly<Record<Tone | "reset", string>> = {
  signal: "\x1b[33m",
  forge: "\x1b[31m",
  iris: "\x1b[35m",
  lens: "\x1b[32m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  reset: "\x1b[0m",
};

export const plainTheme: Theme = {
  rich: false,
  color: false,
  depth: "none",
  motion: false,
  paint: (_tone, text) => text,
  paintMany: (_tones, text) => text,
};

export const resolveTheme = ({ env, isTTY, flag, json }: ResolveThemeOptions): Theme => {
  const jsonMode = Boolean(json);
  const streamTTY = Boolean(isTTY);
  const rich = !jsonMode && (streamTTY || flag === "always");

  let color: boolean;
  if (jsonMode || flag === "never") {
    color = false;
  } else if (flag === "always") {
    color = true;
  } else if (env["NO_COLOR"] !== undefined && env["NO_COLOR"] !== "") {
    color = false;
  } else if (env["TERM"]?.toLowerCase() === "dumb") {
    color = false;
  } else if (env["FORCE_COLOR"] !== undefined && env["FORCE_COLOR"] !== "") {
    color = env["FORCE_COLOR"] !== "0" && env["FORCE_COLOR"] !== "false";
  } else {
    color = streamTTY;
  }

  const depth: ColorDepth = !color
    ? "none"
    : /^(truecolor|24bit)$/i.test(env["COLORTERM"] ?? "") || env["FORCE_COLOR"] === "3"
      ? "truecolor"
      : "ansi16";
  const motion = !jsonMode && streamTTY && color;
  const palette = depth === "truecolor" ? truecolorPalette : ansi16Palette;

  return {
    rich,
    color,
    depth,
    motion,
    paint: (tone, text) => (!color || !text ? text : palette[tone] + text + palette.reset),
    paintMany: (tones, text) =>
      !color || !text || tones.length === 0
        ? text
        : tones.map((tone) => palette[tone]).join("") + text + palette.reset,
  };
};

const lensStatuses = new Set([
  "completed",
  "delivered",
  "ready",
  "ok",
  "active",
  "sent",
  "reconnected",
]);

const signalStatuses = new Set([
  "running",
  "dispatching",
  "sending",
  "starting",
  "waiting",
  "needs-attention",
  "permission",
  "uncertain",
  "stalled",
]);

const forgeStatuses = new Set([
  "failed",
  "blocked",
  "rejected",
  "error",
  "disconnected",
  "unavailable",
  "UNREADABLE",
  "unreadable",
]);

const dimStatuses = new Set(["queued", "cancelled", "disabled", "idle", "closed", "-", "—"]);

export const statusTone = (status: string): Tone | undefined => {
  if (lensStatuses.has(status)) return "lens";
  if (signalStatuses.has(status)) return "signal";
  if (forgeStatuses.has(status) || status.startsWith("UNREADABLE:")) return "forge";
  if (dimStatuses.has(status)) return "dim";
  return undefined;
};

// oxlint-disable-next-line no-control-regex -- Strip tmux DCS passthrough sequences with doubled ESC bytes.
const tmuxRx = /\x1bPtmux;(?:\x1b\x1b|[^\x1b]|\x1b(?![\x1b\\]))*(?:\x1b\\|$)/g;
// oxlint-disable-next-line no-control-regex -- Strip 7-bit and 8-bit DCS, SOS, PM, and APC control strings.
const strRx = /(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[\s\S]*?(?:\x1b\\|\x9c|$)/g;
// oxlint-disable-next-line no-control-regex -- Strip 7-bit and 8-bit OSC sequences even when unterminated.
const oscRx = /(?:\x1b\]|\x9d)(?:[^\x07\x1b\x9c\n]|\x1b(?!\\))*(?:\x07|\x1b\\|\x9c|(?=\n)|$)/g;
// oxlint-disable-next-line no-control-regex -- Strip 7-bit and 8-bit CSI sequences.
const csiRx = /(?:\x1b\[|\x9b)[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]?/g;
// oxlint-disable-next-line no-control-regex -- Strip two-byte and intermediate ESC sequences.
const escRx = /\x1b[\x20-\x2f]*[\x30-\x7e]/g;
// oxlint-disable-next-line no-control-regex -- Strip remaining C0/DEL/C1 controls (except LF and TAB) and BiDi overrides.
const ctrlRx = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g;

export const sanitizeTerminalText = (untrusted: string): string =>
  untrusted
    .replace(/\r\n/g, "\n")
    .replace(tmuxRx, "")
    .replace(strRx, "")
    .replace(oscRx, "")
    .replace(csiRx, "")
    .replace(escRx, "")
    .replace(ctrlRx, "");

export const inline = (untrusted: string): string =>
  sanitizeTerminalText(untrusted).replace(/[\n\t]+/g, " ");

export const formatElapsed = (ms: number): string => {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
};
