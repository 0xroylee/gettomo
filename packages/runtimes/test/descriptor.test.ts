import { expect, test } from "bun:test";
import { descriptor } from "../src/index.ts";

test("exports a runtime adapter descriptor through the public entry point", () => {
  expect(descriptor.kind).toBe("runtime");
  expect(descriptor.package).toBe("@uragentfriends/runtimes");
  expect(descriptor.adapters).toEqual([]);
});
