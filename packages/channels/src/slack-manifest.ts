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

export const slackManifestCreateUrl = (): string =>
  "https://api.slack.com/apps?new_app=1&manifest_yaml=" +
  encodeURIComponent(SLACK_APP_MANIFEST_YAML);
