import { type AdapterDescriptor, defineAdapterPackage } from "@uragentfriends/core";

/**
 * Channel adapters that connect agents to chat surfaces. Channels depend on core only.
 * No adapters ship yet; product features add them in later changes.
 */
export const descriptor: AdapterDescriptor = defineAdapterPackage({
  kind: "channel",
  package: "@uragentfriends/channels",
  adapters: [],
});
