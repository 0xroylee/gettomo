export type { PluginBridge, PluginDestination } from "./plugin-dm.ts";
import { type AdapterDescriptor, defineAdapterPackage } from "@gettomo/core";

/**
 * Channel adapters that connect agents to chat surfaces. Channels depend on core only.
 */
export const descriptor: AdapterDescriptor = defineAdapterPackage({
  kind: "channel",
  package: "@gettomo/channels",
  adapters: ["slack", "discord"],
});
export { startBot } from "./bots.ts";
export {
  configureChannel,
  setChannelDmDefault,
  pairingTokensDiffer,
  discoverPairedChannels,
} from "./config.ts";
export { startSlack } from "./worker.ts";
export { SlackSocket, compareSlackStamp, type SlackIdentity } from "./socket.ts";
export { renderSlackChecklist } from "./bridge.ts";
export {
  parseStopCustomId,
  renderChecklist,
  resolvePhaseReaction,
  resolveReactionEmoji,
  sanitizeThreadContext,
  scanChatMention,
  scanDiscordMention,
  scanSlackMention,
  sharedTurnAnswer,
  STOP_ACTION_ID,
  stopCustomId,
  TURN_REACTION,
  type RenderChecklistOptions,
  type TurnNetwork,
  type TurnPhase,
} from "./turn-ux.ts";
export { openStore } from "./state.ts";
export { summarize, turnProgress } from "./commands.ts";
export * from "./discover.ts";
export { generatePairingCode, matchesPairingCode, isPairingCodeDmText } from "./pairing-code.ts";
export * from "./slack-manifest.ts";

export { formatChat, splitChat } from "./format.ts";

export {
  WINKFOLD_AVATAR_BASE_URL,
  WINKFOLD_AVATAR_SIZE,
  WINKFOLD_STYLE_OPTIONS,
  extractWinkfoldAvatarId,
  isWinkfoldCharacterId,
  isWinkfoldSpec,
  resolveEffectiveAvatar,
  resolveWinkfoldAvatarUrl,
  winkfoldAvatarUrl,
  type RosterAvatar,
  type WinkfoldStyleOption,
} from "./avatars.ts";

export { parseChatControl, executeChatControl, type ChatControl } from "./control.ts";
export { configureWebhook } from "./webhook-store.ts";
export { startWebhook } from "./webhook-return.ts";
