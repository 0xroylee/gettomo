import { type AdapterDescriptor, defineAdapterPackage } from "@gettomo/core";

/**
 * Channel adapters that connect agents to chat surfaces. Channels depend on core only.
 */
export const descriptor: AdapterDescriptor = defineAdapterPackage({
  kind: "channel",
  package: "@gettomo/channels",
  adapters: ["slack", "telegram", "discord"],
});
export { startBot } from "./bots.ts";
export { configureChannel } from "./config.ts";
export { startSlack } from "./worker.ts";
