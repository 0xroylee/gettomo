import type { E2EConfig } from "e2e";

export default {
  tests: "consumer/*.e2e.ts",
  // The runner requires a platform label even for a process-only target.
  targets: [{ name: "gettomo", platform: "web" }],
  workers: 1,
  retries: 0,
} satisfies E2EConfig;
