import { expect, test } from "bun:test";
import { mcpWaitArgs } from "../src/mcp.ts";

// The integration suite's 30 s deadline cannot observe a 45 s default wait.
test("MCP defaults only omitted timeouts and leaves explicit values for RPC validation", () => {
  expect(mcpWaitArgs({})["timeoutMs"]).toBe(45_000);
  for (const timeoutMs of [1, 600_000, 0, null]) {
    expect(mcpWaitArgs({ timeoutMs })["timeoutMs"]).toBe(timeoutMs);
  }
});
