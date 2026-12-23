export const SLACK_APP_MANIFEST = {
  display_information: {
    name: "GetTomo",
  },
  features: {
    app_home: {
      home_tab_enabled: false,
      messages_tab_enabled: true,
      messages_tab_read_only_enabled: false,
    },
    bot_user: {
      display_name: "GetTomo",
      always_online: false,
    },
  },
  oauth_config: {
    scopes: {
      bot: [
        "app_mentions:read",
        "channels:history",
        "channels:read",
        "chat:write",
        "groups:history",
        "groups:read",
        "im:history",
      ],
    },
  },
  settings: {
    socket_mode_enabled: true,
    interactivity: {
      is_enabled: true,
    },
    event_subscriptions: {
      bot_events: ["app_mention", "message.channels", "message.groups", "message.im"],
    },
  },
} as const;

export const SLACK_APP_MANIFEST_JSON = JSON.stringify(SLACK_APP_MANIFEST);

export const SLACK_APP_MANIFEST_YAML = `display_information:
  name: GetTomo
features:
  app_home:
    home_tab_enabled: false
    messages_tab_enabled: true
    messages_tab_read_only_enabled: false
  bot_user:
    display_name: GetTomo
    always_online: false
oauth_config:
  scopes:
    bot:
      - app_mentions:read
      - channels:history
      - channels:read
      - chat:write
      - groups:history
      - groups:read
      - im:history
settings:
  socket_mode_enabled: true
  interactivity:
    is_enabled: true
  event_subscriptions:
    bot_events:
      - app_mention
      - message.channels
      - message.groups
      - message.im
`;

export const SLACK_APPS_URL = "https://api.slack.com/apps";
export const SLACK_NEW_APP_URL = "https://api.slack.com/apps?new_app=1";

export const slackManifestCreateUrl = (): string => SLACK_NEW_APP_URL;
export const slackAppOauthUrl = (appId: string): string =>
  `${SLACK_APPS_URL}/${encodeURIComponent(appId)}/oauth`;
