import { type AdapterDescriptor, defineAdapterPackage } from "@uragentfriends/core";

/**
 * Storage adapters. Each adapter implements the Storage port from @uragentfriends/core.
 * No adapters ship yet; product features add them in later changes.
 */
export const descriptor: AdapterDescriptor = defineAdapterPackage({
  kind: "storage",
  package: "@uragentfriends/storage",
  adapters: [],
});
