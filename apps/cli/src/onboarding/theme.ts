export const colors = {
  signal: "\x1b[38;2;255;204;55m",
  forge: "\x1b[38;2;255;106;68m",
  iris: "\x1b[38;2;183;152;255m",
  lens: "\x1b[38;2;117;226;193m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  reset: "\x1b[0m",
};

export const paint = (color: keyof typeof colors, text: string) =>
  colors[color] + text + colors.reset;

// Values received from the terminal or a remote API must remain on one display line.
// oxlint-disable-next-line no-control-regex -- Keep control bytes out of terminal labels.
export const inline = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
export const badge = (label: string, available: boolean) =>
  paint(available ? "lens" : "dim", "[" + label + "]");
export const heading = (label = "GetTomo setup") => paint("signal", "◆  " + label) + "\n│\n";
export const stepLabel = (step: number, total: number, label: string) =>
  `Step ${step}/${total} · ${label}`;
export const summary = (lines: readonly string[]) =>
  [
    paint("signal", "╭─ GetTomo setup"),
    ...lines.map((line) => (line ? "│  " + inline(line) : "│")),
    paint("signal", "╰─"),
    "",
  ].join("\n");
