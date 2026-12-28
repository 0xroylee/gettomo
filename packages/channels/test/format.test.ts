import { expect, test } from "bun:test";
import { formatChat, splitChat } from "../src/index.ts";

test("file references become portable outside inline and fenced code", () => {
  const source =
    "[source](file:///work/private/core.ts#L10-L20) file:///work/doc%20name.md#L4\n" +
    "`file:///inline.ts#L8`\n```ts\nfile:///fenced.ts#L6\n```";
  for (const network of ["slack", "discord", "telegram"] as const) {
    expect(formatChat(source, network)).toBe(
      "`core.ts:10-20` `doc_name.md:4`\n`file:///inline.ts#L8`\n```ts\nfile:///fenced.ts#L6\n```",
    );
  }
});

test("Slack renders headings and bold and escapes untrusted mentions and raw markup", () => {
  const source =
    "# Heading\n**Done**. Private result <!here> & <@U123>\n" +
    "[Docs](https://example.com/a?x=1&y=2)\n`**literal** <tag>`\n```md\n# Code\n**code**\n```";
  expect(formatChat(source, "slack")).toBe(
    "*Heading*\n*Done*. Private result &lt;!here&gt; &amp; &lt;@U123&gt;\n" +
      "<https://example.com/a?x=1&amp;y=2|Docs>\n`**literal** &lt;tag&gt;`\n```md\n# Code\n**code**\n```",
  );
});

test("all chunks close fenced code, including truncated and originally unclosed output", () => {
  for (const count of [2, Infinity]) {
    const chunks = splitChat("```ts\n" + "x😀\n".repeat(100), 80, count);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(80);
      expect(chunk.match(/```/g)).toHaveLength(2);
      expect(chunk.startsWith("```ts\n")).toBe(true);
      expect(chunk).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    }
  }
});

test("uninterrupted backticks cannot prevent the splitter from making progress", () => {
  const parts = splitChat("`".repeat(2500), 2000);
  expect(parts).toHaveLength(2);
  expect(
    parts.every((part) => part.length <= 2000 && (part.match(/```/g)?.length ?? 0) % 2 === 0),
  ).toBe(true);
});

test.each([
  ["slack", 3500],
  ["telegram", 2000],
  ["discord", 1000],
] as const)(
  "%s formats file references spanning the %i-character boundary before splitting",
  (network, limit) => {
    const source =
      "x".repeat(limit - 13) + " file:///work/private/src/main.ts#L10 " + "y".repeat(100);
    const parts = splitChat(formatChat(source, network), limit);
    expect(parts.some((part) => part.includes("`main.ts:10`"))).toBe(true);
    expect(parts.join("")).not.toMatch(/file:\/\/|work\/private/);
  },
);

test("Slack fallback preserves lists, checklists and quotes without interpreting code", () => {
  const source =
    "## Review\n- **One** and ~~two~~\n  - [x] checked\n  - [ ] waiting\n> quoted\n```sh\n- [ ] literal\n```";
  expect(formatChat(source, "slack")).toBe(
    "*Review*\n• *One* and ~two~\n  ☑ checked\n  ☐ waiting\n> quoted\n```sh\n- [ ] literal\n```",
  );
  expect(formatChat(source, "discord")).toBe(source);
  expect(formatChat(source, "telegram")).toBe(source);
});
