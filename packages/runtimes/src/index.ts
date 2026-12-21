import { type AdapterDescriptor, defineAdapterPackage } from "@uragentfriends/core";

/**
 * Agent runtime adapters. Each adapter implements the AgentRuntime port from @uragentfriends/core.
 * No adapters ship yet; product features add them in later changes.
 */
export const descriptor: AdapterDescriptor = defineAdapterPackage({
  kind: "runtime",
  package: "@uragentfriends/runtimes",
  adapters: [],
});
