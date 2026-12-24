import {
  type ColorFlag,
  inline,
  parseColorFlag,
  resolveTheme,
  type Theme,
  type Tone,
  truecolorPalette,
} from "../theme.ts";

export { type ColorFlag, inline, parseColorFlag, resolveTheme, type Theme, type Tone };

export const colors = truecolorPalette;

const defaultOnboardingTheme = resolveTheme({
  env: { COLORTERM: "truecolor" },
  isTTY: true,
});

export const paint = (color: Tone, text: string, theme: Theme = defaultOnboardingTheme) =>
  theme.paint(color, text);

export const rail = (theme: Theme = defaultOnboardingTheme) => theme.paint("dim", "│");

export const railLine = (theme: Theme, content = "") =>
  content ? `${rail(theme)}  ${content}` : rail(theme);

export const railBlock = (theme: Theme, text: string) =>
  text
    .replace(/\n$/u, "")
    .split("\n")
    .map((line) => railLine(theme, line))
    .join("\n") + "\n";

export const badge = (label: string, available: boolean, theme: Theme = defaultOnboardingTheme) =>
  theme.paint(available ? "lens" : "dim", `[${label}]`);

export const heading = (label = "GetTomo setup", theme: Theme = defaultOnboardingTheme) =>
  `${theme.paint("signal", `◆  ${label}`)}\n${rail(theme)}\n`;

export const stepLabel = (step: number, total: number, label: string) =>
  `Step ${step}/${total} · ${label}`;

export const summary = (lines: readonly string[], theme: Theme = defaultOnboardingTheme) =>
  [
    theme.paint("signal", "╭─ GetTomo setup"),
    ...lines.map((line) => (line ? `${rail(theme)}  ${inline(line)}` : rail(theme))),
    theme.paint("signal", "╰─"),
    "",
  ].join("\n");
