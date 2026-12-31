import { runtimeNames, type AdapterDescriptor, defineAdapterPackage } from "@gettomo/core";

export {
  type DeliveryPreview,
  type DeliveryResult,
  exclusionReason,
  githubRepo,
  previewDelivery,
  verifyDelivery,
  publishDelivery,
  deliveryTarget,
  publishedDelivery,
} from "./delivery.ts";
export {
  hasTerminalHostBinary,
  isTerminalHost,
  probeTerminalHost,
  type TerminalHostProbe,
} from "./terminal-host.ts";
export { sourceCheckout } from "./worktree.ts";
export { makeAlmaRuntime } from "./alma-runtime.ts";
export { makeTerminalRuntime } from "./terminal-runtime.ts";
export { runTerminalWorker } from "./terminal-worker.ts";
export {
  DEFAULT_PASEO_URL,
  isValidPaseoUrl,
  makePaseoRuntime,
  type PaseoRuntimeOptions,
} from "./paseo-runtime.ts";
export {
  defaultScenarioProviders,
  makeScriptedRuntime,
  type Scenario,
} from "./scripted-runtime.ts";

/**
 * Agent runtime adapters implementing the AgentRuntime port from @gettomo/core.
 * Paseo uses its SDK. Terminal hosts share a worker. Scripted runs are for tests.
 */
export const descriptor: AdapterDescriptor = defineAdapterPackage({
  kind: "runtime",
  package: "@gettomo/runtimes",
  adapters: [...runtimeNames, "scripted"],
});
