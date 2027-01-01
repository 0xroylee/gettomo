import { gettomoEnv, type Environment } from "@gettomo/platform";

export const experimental = { mcp: "mcp", discord: "discord" } as const;
type Feature = (typeof experimental)[keyof typeof experimental];

export const discordOptIn = `GETTOMO_EXPERIMENTAL=${experimental.discord}` as const;

export const experimentalMessage = {
  mcp: `MCP is experimental and off by default since 0.7.0. Set GETTOMO_EXPERIMENTAL=${experimental.mcp} in the server environment of your MCP client to turn it on.`,
  discord: `Discord is experimental and off by default since 0.7.0. Set ${discordOptIn} to turn it on, then restart the bridge.`,
} as const satisfies Record<Feature, string>;

const includesFeature = (value: string, feature: Feature) =>
  value.split(",").some((name) => name.trim() === feature);

export const experimentalEnabled = (env: Environment, feature: Feature) =>
  includesFeature(gettomoEnv(env, "EXPERIMENTAL") ?? "", feature);
