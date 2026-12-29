// Public copy comes only from explicit owner input or reviewed file and check metadata.
export type PublicText = {
  title?: string;
  summary?: string;
  observed?: string;
  limits?: string;
};

export function publicText(fields: Record<keyof PublicText, string | undefined>) {
  const edits: PublicText = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    const text = value.trim();
    if (
      !text ||
      text.length > (key === "title" ? 100 : 500) ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\\<>]/u.test(value) ||
      /(?:~|\.\.?|[a-z]:|\$HOME)\/|(?:^|[^\w])\/(?:[\w.-]+\/|(?:Users|home|private|tmp|var|etc|root|opt)\b)/i.test(
        text,
      ) ||
      /\b(?:[a-f0-9]{16,}|gh[pousr]_\w+|github_pat_\w+|sk-[\w-]+|AKIA[A-Z0-9]+|bearer\s+\S+|[a-z0-9_-]*(?:token|secret|pass(?:word|wd|phrase)|pwd|(?:api|access|private)[ _-]?key|credentials?|auth(?:orization)?|approval|cookie|session[_-]?id)\s*["']?\s*[:=])|--approve\b/i.test(
        text,
      )
    )
      throw Error("Use short public text without credentials, paths or control characters.");
    Object.assign(edits, { [key]: text });
  }
  return Object.keys(edits).length ? edits : undefined;
}

export function proposal({
  files,
  tree,
  copy,
}: {
  files: string[];
  tree: string;
  copy?: { deliveryRecord: string; edits: PublicText };
}) {
  if (!copy) return undefined;
  const { deliveryRecord, edits } = copy;
  const file = files[0]?.slice(2).split("/").at(-1);
  const target =
    file && /^[a-z0-9][a-z0-9_.-]{0,60}$/i.test(file)
      ? file + (files.length > 1 ? " and " + (files.length - 1) + " more" : "")
      : files.length + (files.length === 1 ? " file" : " files");
  const title = edits.title ?? "Update " + target;
  const body = [
    edits.summary ?? title + ".",
    ...(edits.observed ? ["## Observed failure", edits.observed] : []),
    "Independent review passed for tree " + tree + ".",
    "## Limits",
    edits.limits ?? "Verification covers the local checks below.",
    "## Delivery record",
    deliveryRecord,
  ].join("\n\n");
  return { title, body };
}
