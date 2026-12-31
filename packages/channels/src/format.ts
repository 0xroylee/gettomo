import type { Network } from "./state.ts";

export const escapeSlack = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function fileReference(url: string) {
  const [path, fragment] = url.slice(8).split("#", 2);
  let name = path?.split("/").at(-1) || "file";
  try {
    name = decodeURIComponent(name);
  } catch {
    // Leave malformed percent escapes literal.
  }
  name = name.replace(/[`\s<>|]/g, "_");
  const lines = /^L(\d+)(?:-L?(\d+))?$/.exec(fragment ?? "");
  return "`" + name + (lines ? ":" + lines[1] + (lines[2] ? "-" + lines[2] : "") : "") + "`";
}

const portableFiles = (part: string) =>
  part.replace(
    /\[[^\]\n]*\]\((file:\/\/\/[^\s)]+)\)|(file:\/\/\/[^\s<>)`]+)/g,
    (_, linked: string | undefined, bare: string | undefined) =>
      fileReference(linked ?? bare ?? ""),
  );

const codeParts = /(```[\s\S]*?(?:```|$)|`[^`\n]+`)/g;

// Slack translates standard Markdown in messages. Leave code literal and never
// pass user-authored Slack control sequences or local file links through as markup.
export function slackMarkdown(text: string) {
  return text
    .split(codeParts)
    .map((part, index) =>
      index % 2
        ? part
        : portableFiles(part)
            .replace(/<([^>\n]+)>/g, "&lt;$1&gt;")
            .replace(/(^|\s)@(channel|everyone|here)\b/gi, "$1＠$2"),
    )
    .join("");
}
export function formatChat(text: string, network: Network) {
  return text
    .split(codeParts)
    .map((part, index) => {
      if (index % 2) return network === "slack" ? escapeSlack(part) : part;
      const files = portableFiles(part);
      if (network !== "slack") return files;
      return files
        .split(/(\[[^\]\n]+\]\(https?:\/\/[^\s<>)|]+\)|https?:\/\/[^\s<>`|]+)/g)
        .map((segment, link) => {
          if (link % 2) {
            const match = /^\[([^\]]+)\]\((.*)\)$/.exec(segment);
            const href = match?.[2] ?? segment;
            try {
              const url = new URL(href);
              if (!url.username && !url.password)
                return (
                  "<" +
                  escapeSlack(href) +
                  (match ? "|" + escapeSlack(match[1]!).replaceAll("|", "&#124;") : "") +
                  ">"
                );
            } catch {
              // Escape malformed URLs as plain text.
            }
          }
          return escapeSlack(segment)
            .replace(
              /^([ \t]*)[-*+] +\[([ xX])\] +/gm,
              (_, indent: string, checked: string) => indent + (checked === " " ? "☐ " : "☑ "),
            )
            .replace(/^([ \t]*)[-*+] +/gm, "$1• ")
            .replace(/^&gt; /gm, "> ")
            .replace(/~~([^~\n]+)~~/g, "~$1~")
            .replace(/\b__([^_\n]+)__\b/g, "*$1*")
            .replace(
              /^#{1,6}[ \t]+(.+)$/gm,
              (_, heading: string) => "*" + heading.replaceAll("**", "") + "*",
            )
            .replace(/\*\*([^*\n]+)\*\*/g, "*$1*");
        })
        .join("");
    })
    .join("");
}

/** Close and reopen fenced code at each transport boundary. */
export function splitChat(text: string, limit: number, count = Infinity, truncation = "…") {
  const parts: string[] = [];
  let reopen = "";
  while (text.length || reopen) {
    const room = Math.max(1, limit - reopen.length - 4);
    const last = parts.length + 1 === count;
    const clipped = text.length > room;
    const hint = clipped && last ? "\n" + truncation : "";
    const max = Math.max(2, room - hint.length);
    const newline = clipped && !last ? text.lastIndexOf("\n", max - 1) : -1;
    let cut = Math.min(text.length, newline > max / 2 ? newline + 1 : max);
    if (cut < text.length) {
      // Keep short inline references intact when a transport limit crosses them.
      for (const match of text
        .slice(0, cut + 512)
        .matchAll(/(?<!`)`(?!`)[^`\n]{1,510}`(?!`)|<https?:\/\/[^<>\n]{1,500}>/g)) {
        if (match.index > 0 && match.index < cut && match.index + match[0].length > cut) {
          cut = match.index;
          break;
        }
      }
      while (cut > 0 && text[cut - 1] === "`" && text[cut] === "`") cut--;
      if (!cut) cut = Math.min(max, text.length);
      if (cut > 1 && /[\uD800-\uDBFF]/.test(text[cut - 1] ?? "")) cut--;
    }
    const chunk = reopen + text.slice(0, cut);
    let fence = "";
    for (const match of chunk.matchAll(/```([^\n`]*)/g))
      fence = fence ? "" : "```" + (match[1]?.trim().match(/^[\w+-]{1,24}$/)?.[0] ?? "") + "\n";
    parts.push(chunk + (fence ? "\n```" : "") + hint);
    if (last || cut === text.length) break;
    reopen = fence;
    text = text.slice(cut);
  }
  return parts;
}
