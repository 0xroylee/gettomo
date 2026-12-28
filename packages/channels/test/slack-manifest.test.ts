import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  SLACK_APP_MANIFEST,
  SLACK_APP_MANIFEST_JSON,
  SLACK_APP_MANIFEST_YAML,
  slackAppOauthUrl,
  slackManifestCreateUrl,
} from "../src/index.ts";

const allowedKeys = {
  root: new Set([
    "_metadata",
    "display_information",
    "features",
    "oauth_config",
    "settings",
    "functions",
  ]),
  display_information: new Set(["name", "description", "long_description", "background_color"]),
  features: new Set([
    "app_home",
    "bot_user",
    "shortcuts",
    "slash_commands",
    "unfurl_domains",
    "workflow_steps",
  ]),
  app_home: new Set(["home_tab_enabled", "messages_tab_enabled", "messages_tab_read_only_enabled"]),
  bot_user: new Set(["display_name", "always_online"]),
  oauth_config: new Set(["redirect_urls", "scopes", "token_management_enabled"]),
  scopes: new Set(["bot", "user"]),
  settings: new Set([
    "allowed_ip_address_ranges",
    "event_subscriptions",
    "function_runtime",
    "incoming_webhooks",
    "interactivity",
    "org_deploy_enabled",
    "siws_links",
    "socket_mode_enabled",
    "token_rotation_enabled",
  ]),
  interactivity: new Set(["is_enabled", "request_url", "message_menu_options_url"]),
  event_subscriptions: new Set(["request_url", "bot_events", "user_events"]),
} as const;

const eventRequiredScopes: Record<string, string> = {
  app_mention: "app_mentions:read",
  "message.channels": "channels:history",
  "message.groups": "groups:history",
  "message.im": "im:history",
};

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`${path} must be an object`);
  return value as Record<string, unknown>;
}

function checkAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new Error(`Unknown Slack manifest key ${path}.${key}`);
  }
}

function validateSlackManifestYaml(yaml: string) {
  const root = asRecord(Bun.YAML.parse(yaml), "manifest");
  checkAllowedKeys(root, allowedKeys.root, "manifest");

  const display = asRecord(root["display_information"], "display_information");
  checkAllowedKeys(display, allowedKeys.display_information, "display_information");
  if (typeof display["name"] !== "string" || !display["name"].trim())
    throw new Error("display_information.name is required");

  const features = asRecord(root["features"], "features");
  checkAllowedKeys(features, allowedKeys.features, "features");
  if ("app_home" in features) {
    const appHome = asRecord(features["app_home"], "features.app_home");
    checkAllowedKeys(appHome, allowedKeys.app_home, "features.app_home");
  }
  const botUser = asRecord(features["bot_user"], "features.bot_user");
  checkAllowedKeys(botUser, allowedKeys.bot_user, "features.bot_user");

  const oauth = asRecord(root["oauth_config"], "oauth_config");
  checkAllowedKeys(oauth, allowedKeys.oauth_config, "oauth_config");
  const scopes = asRecord(oauth["scopes"], "oauth_config.scopes");
  checkAllowedKeys(scopes, allowedKeys.scopes, "oauth_config.scopes");
  const botScopes = scopes["bot"];
  if (!Array.isArray(botScopes) || !botScopes.every((s) => typeof s === "string"))
    throw new Error("oauth_config.scopes.bot must be a string list");

  const slashCommands = features["slash_commands"];
  if (slashCommands !== undefined) {
    if (!Array.isArray(slashCommands) || !botScopes.includes("commands"))
      throw new Error("Slash commands require the commands scope");
    for (const entry of slashCommands) {
      const slash = asRecord(entry, "features.slash_commands");
      checkAllowedKeys(
        slash,
        new Set(["command", "description", "should_escape", "usage_hint"]),
        "features.slash_commands",
      );
      if (
        typeof slash["command"] !== "string" ||
        !/^\/[a-z][a-z0-9-]{0,31}$/.test(slash["command"]) ||
        typeof slash["description"] !== "string" ||
        !slash["description"].trim() ||
        typeof slash["should_escape"] !== "boolean" ||
        (slash["usage_hint"] !== undefined && typeof slash["usage_hint"] !== "string")
      )
        throw new Error("Invalid Slack slash command");
    }
  }

  const settings = asRecord(root["settings"], "settings");
  checkAllowedKeys(settings, allowedKeys.settings, "settings");
  const socketMode = settings["socket_mode_enabled"] === true;

  if ("interactivity" in settings) {
    const interactivity = asRecord(settings["interactivity"], "settings.interactivity");
    checkAllowedKeys(interactivity, allowedKeys.interactivity, "settings.interactivity");
    if (typeof interactivity["is_enabled"] !== "boolean")
      throw new Error("settings.interactivity.is_enabled must be a boolean");
    if (
      interactivity["is_enabled"] &&
      !socketMode &&
      typeof interactivity["request_url"] !== "string"
    )
      throw new Error("settings.interactivity.request_url is required without Socket Mode");
  }

  if ("event_subscriptions" in settings) {
    const events = asRecord(settings["event_subscriptions"], "settings.event_subscriptions");
    checkAllowedKeys(events, allowedKeys.event_subscriptions, "settings.event_subscriptions");
    const botEvents = events["bot_events"];
    if (!Array.isArray(botEvents) || !botEvents.every((e) => typeof e === "string"))
      throw new Error("settings.event_subscriptions.bot_events must be a string list");
    for (const event of botEvents) {
      const requiredScope = eventRequiredScopes[event];
      if (requiredScope && !botScopes.includes(requiredScope))
        throw new Error(`Event ${event} requires bot scope ${requiredScope}`);
    }
  }
}

test("the bundled Slack manifest matches docs/slack-manifest.yaml and Slack's schema", () => {
  expect(SLACK_APP_MANIFEST_YAML).toBe(
    readFileSync(new URL("../../../docs/slack-manifest.yaml", import.meta.url), "utf8"),
  );
  expect(Bun.YAML.parse(SLACK_APP_MANIFEST_YAML)).toEqual(SLACK_APP_MANIFEST);
  expect(JSON.parse(SLACK_APP_MANIFEST_JSON)).toEqual(SLACK_APP_MANIFEST);
  expect(SLACK_APP_MANIFEST.features.app_home.home_tab_enabled).toBe(true);
  expect(SLACK_APP_MANIFEST.settings.event_subscriptions.bot_events).toContain("app_home_opened");
  const scopes = SLACK_APP_MANIFEST.oauth_config.scopes.bot;
  expect(scopes[scopes.indexOf("chat:write") + 1]).toBe("chat:write.customize");
  expect(scopes).toContain("reactions:write");
  validateSlackManifestYaml(SLACK_APP_MANIFEST_YAML);
  const url = new URL(slackManifestCreateUrl());
  expect(slackManifestCreateUrl()).toBe("https://api.slack.com/apps?new_app=1");
  expect(url.searchParams.has("manifest_yaml")).toBe(false);
  expect(url.searchParams.has("manifest_json")).toBe(false);
  expect(slackAppOauthUrl("A0123ABC")).toBe("https://api.slack.com/apps/A0123ABC/oauth");
});

test("rejects the invalid settings.interactivity.enabled key and unknown manifest fields", () => {
  expect(() =>
    validateSlackManifestYaml(SLACK_APP_MANIFEST_YAML.replace("is_enabled: true", "enabled: true")),
  ).toThrow("Unknown Slack manifest key settings.interactivity.enabled");
  expect(() =>
    validateSlackManifestYaml(SLACK_APP_MANIFEST_YAML + "  unknown_flag: true\n"),
  ).toThrow("Unknown Slack manifest key settings.unknown_flag");
});
