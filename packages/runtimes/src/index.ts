import { type AdapterDescriptor, defineAdapterPackage } from "@uragentfriends/core";

export {
  type DeliveryPreview,
  type DeliveryResult,
  exclusionReason,
  githubRepo,
  previewDelivery,
  publishDelivery,
} from "./delivery.ts";
export { isTerminalHost } from "./terminal-host.ts";
export { makeTerminalRuntime } from "./terminal-runtime.ts";
export { runTerminalWorker } from "./terminal-worker.ts";
export { DEFAULT_PASEO_URL, makePaseoRuntime, type PaseoRuntimeOptions } from "./paseo-runtime.ts";
export {
  defaultScenarioProviders,
  makeScriptedRuntime,
  type Scenario,
} from "./scripted-runtime.ts";

/**
 * Agent runtime adapters implementing the AgentRuntime port from @uragentfriends/core.
 * Paseo uses its SDK. Terminal hosts share a worker. Scripted runs are for tests.
 */
export const descriptor: AdapterDescriptor = defineAdapterPackage({
  kind: "runtime",
  package: "@uragentfriends/runtimes",
  adapters: ["paseo", "orca", "herdr", "rex", "scripted"],
});
