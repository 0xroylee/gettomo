import { FriendsError } from "./errors.ts";

export const removalReason = { duplicate: "duplicate", before: "before" } as const;

interface Removal {
  readonly line: number;
  readonly entry: string;
  readonly reason: (typeof removalReason)[keyof typeof removalReason];
}

export interface MemoryCompaction {
  readonly removals: readonly Removal[];
  readonly approvalCode: string | null;
  readonly applied: boolean;
}

export function isMemoryDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

// Walk backwards so the last surviving occurrence wins, independent of dates.
// Keep the original line separators and BOM outside the entry comparison.
export function planMemoryCompaction(source: string, before: string | null) {
  const bom = source.startsWith("\uFEFF") ? "\uFEFF" : "";
  const lines = source.slice(bom.length).split(/(?<=\n)/);
  const seen = new Set<string>();
  const removals: Removal[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.replace(/\r?\n$/, "");
    const match = /^- (\d{4}-\d{2}-\d{2}): (.+)$/u.exec(line);
    const plainNote = /^- (?!\s*(?:\d{4}-|```|~~~)).+$/u.test(line);
    const structural = /^[ \t]*$/.test(line) || /^#{1,6} .+$/u.test(line);
    if (!line.includes("\0") && (plainNote || structural)) continue;
    // Tabs are quoted in the preview. Other controls can hide or reorder the text.
    if (
      !match ||
      !isMemoryDate(match[1]!) ||
      !match[2]!.trim() ||
      /(?!\t)[\p{Cc}\p{Bidi_Control}]/u.test(line)
    ) {
      throw new FriendsError({
        code: "blocked",
        message: `Unsupported MEMORY.md line ${i + 1}. Review dates, controls and Markdown in the editor before compacting.`,
      });
    }
    const [, date, body] = match;
    const expired = before !== null && date! < before;
    if (!expired && !seen.has(body!)) {
      seen.add(body!);
      continue;
    }
    removals.push({
      line: i + 1,
      entry: line.slice(2),
      reason: expired ? removalReason.before : removalReason.duplicate,
    });
    lines[i] = "";
  }
  return { removals: removals.toReversed(), text: bom + lines.join("") };
}
