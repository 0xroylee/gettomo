import { type AdapterDescriptor, defineAdapterPackage } from "@uragentfriends/core";

export { DEFAULT_PASEO_URL, makePaseoRuntime, type PaseoRuntimeOptions } from "./paseo-runtime.ts";
export {
  defaultScenarioProviders,
  makeScriptedRuntime,
  type Scenario,
} from "./scripted-runtime.ts";

/**
 * Agent runtime adapters implementing the AgentRuntime port from @uragentfriends/core.
 * `paseo` talks to a Paseo daemon; `scripted` is deterministic, for tests and demos.
 */
export const descriptor: AdapterDescriptor = defineAdapterPackage({
  kind: "runtime",
  package: "@uragentfriends/runtimes",
  adapters: ["paseo", "scripted"],
});
