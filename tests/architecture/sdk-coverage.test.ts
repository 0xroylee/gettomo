import { expect, test } from "bun:test";
import { checkSdkCoverage } from "../../scripts/check-sdk-coverage.ts";

const sources = ["large.ts", "small.ts"];
const record = (file: string, covered: number, total: number) =>
  `SF:${file}\nLF:${total}\nLH:${covered}\nend_of_record\n`;

test("90% across SDK lines passes even if a small file is uncovered", () => {
  const report =
    record("packages/sdk/src/large.ts", 90, 90) +
    record("packages/sdk/src/small.ts", 0, 10) +
    record("examples/app.ts", 0, 1000);
  expect(checkSdkCoverage(report, sources)).toContain("90.00%");
});

test("a shortfall fails even when rounding and averaging would pass", () => {
  const report =
    record("packages/sdk/src/large.ts", 89998, 99999) +
    record("packages/sdk/src/small.ts", 1, 1) +
    record("examples/app.ts", 1000, 1000);
  expect(() => checkSdkCoverage(report, sources)).toThrow("below 90%");
});

test("incomplete or impossible line counts cannot pass", () => {
  const large = record("packages/sdk/src/large.ts", 90, 90);
  for (const bad of [
    "",
    record("packages/sdk/src/small.ts", 11, 10),
    "SF:packages/sdk/src/small.ts\nLF:10\nend_of_record\n",
    large,
  ]) {
    expect(() => checkSdkCoverage(large + bad, sources)).toThrow();
  }
});
