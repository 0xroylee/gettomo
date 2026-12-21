import { expect, test } from "bun:test";
import { descriptor } from "../src/index.ts";

test("exports a storage adapter descriptor through the public entry point", () => {
  expect(descriptor.kind).toBe("storage");
  expect(descriptor.package).toBe("@uragentfriends/storage");
  expect(descriptor.adapters).toEqual([]);
});
