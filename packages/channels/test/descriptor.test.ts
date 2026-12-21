import { expect, test } from "bun:test";
import { descriptor } from "../src/index.ts";

test("exports a channel adapter descriptor through the public entry point", () => {
  expect(descriptor.kind).toBe("channel");
  expect(descriptor.package).toBe("@uragentfriends/channels");
  expect(descriptor.adapters).toEqual(["slack", "telegram", "discord"]);
});
