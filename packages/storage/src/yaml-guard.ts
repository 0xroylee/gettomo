const keyPattern = /^\s*("(?:[^"\\]|\\[\s\S])*"|'(?:[^']|'')*'|[a-zA-Z][a-zA-Z0-9_.-]*)\s*:/;

function rememberKey(entry: string, seen: Set<string>) {
  const match = keyPattern.exec(entry);
  if (!match) throw new Error("Expected a mapping key");
  const key = String(Bun.YAML.parse(match[1]!));
  if (seen.has(key)) throw new Error("Duplicate mapping key");
  seen.add(key);
  return { key, end: match[0].length };
}

/** Check flow collections across line boundaries before Bun collapses duplicate keys. */
function scanFlow(source: string, start: number): number {
  const stack: { close: string; startsValue: boolean; needsKey: boolean; keys: Set<string> }[] = [];
  let quote = "";
  let comment = false;
  for (let i = start; i < source.length; i++) {
    const c = source[i]!;
    if (comment) {
      if (c === "\n" || c === "\r") comment = false;
      continue;
    }
    if (quote) {
      if ((quote === '"' && c === "\\") || (quote === "'" && c === "'" && source[i + 1] === "'"))
        i++;
      else if (c === quote) quote = "";
      continue;
    }
    if (c === "#" && /[\s,{[]/.test(source[i - 1] ?? "")) {
      comment = true;
      continue;
    }
    if (/\s/.test(c)) continue;
    const parent = stack.at(-1);
    if (c === parent?.close) {
      stack.pop();
      if (!stack.length) return i + 1;
      continue;
    }
    if (parent?.needsKey) {
      const keyEnd = i + rememberKey(source.slice(i), parent.keys).end;
      parent.needsKey = false;
      parent.startsValue = true;
      i = keyEnd - 1;
      continue;
    }
    if (c === "{" || c === "[") {
      if (parent) parent.startsValue = false;
      stack.push({
        close: c === "{" ? "}" : "]",
        startsValue: true,
        needsKey: c === "{",
        keys: new Set(),
      });
    } else if (c === "," && parent) {
      parent.needsKey = parent.close === "}";
      parent.startsValue = true;
    } else if (parent) {
      if ((c === '"' || c === "'") && parent.startsValue) quote = c;
      parent.startsValue = false;
    }
  }
  throw new Error("Unclosed flow collection");
}

const significant = (line: string) => {
  const text = line.trim();
  return text && !text.startsWith("#") && !/^(?:---|\.\.\.)(?:\s+#.*)?$/.test(text);
};
// Commands nest every value. Home defaults nest only the provider settings map.
export function rejectDuplicateKeys(source: string, nested: boolean | string = false) {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const first = lines.findIndex(significant);
  if (first < 0) return;
  const firstLine = lines[first]!;
  const indent = firstLine.length - firstLine.trimStart().length;
  if (firstLine.trimStart().startsWith("{")) {
    scanFlow(lines.slice(first).join("\n"), indent);
    return;
  }
  const keys = new Set<string>();
  for (let i = first; i < lines.length; i++) {
    const line = lines[i]!;
    if (!significant(line) || line.length - line.trimStart().length !== indent) continue;
    const { key, end: keyEnd } = rememberKey(line, keys);
    const valueStart = line.slice(keyEnd).search(/\S/);
    const value = valueStart < 0 ? "" : line.slice(keyEnd + valueStart);
    if (value.startsWith("{") || value.startsWith("[")) {
      const end = scanFlow(lines.slice(i).join("\n"), keyEnd + valueStart);
      i += lines.slice(i).join("\n").slice(0, end).split("\n").length - 1;
    } else if (nested === true || key === nested) {
      if (value && !value.startsWith("#")) throw new Error("Expected a settings mapping");
      const next = lines.findIndex(
        (entry, index) =>
          index > i && significant(entry) && entry.length - entry.trimStart().length <= indent,
      );
      const end = next < 0 ? lines.length : next;
      rejectDuplicateKeys(lines.slice(i + 1, end).join("\n"));
      i = end - 1;
    }
  }
}
