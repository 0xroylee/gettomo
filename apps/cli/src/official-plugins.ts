import { networks } from "./onboarding/channel-setup.ts";

export const official = {
  "vercel-factory": {
    version: "~0.3.0",
    legacy: "~0.1.0 || ~0.2.0",
    command: "factory",
    channels: [],
  },
  "team-manager": { version: "0.2.0", legacy: "0.1.0", command: "today", channels: networks },
  "github-review": { version: "0.1.0 || 0.1.1", command: "prs", channels: ["slack"] },
} as const;
