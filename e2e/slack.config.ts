import { web } from "@e2e-dev/web";
import type { E2EConfig } from "e2e";

const live = process.env["DOGFOOD_BROWSER_LIVE"] === "1";
if (live === Boolean(process.env["DOGFOOD_FIXTURE"])) {
  throw new Error("Choose npm run slack for replay or npm run live for a dedicated Slack pilot.");
}
if (
  live &&
  (process.env["CI"] || process.env["SLACK_BOT_TOKEN"] || process.env["SLACK_APP_TOKEN"])
) {
  throw new Error("Use a local terminal without listener tokens for Slack Web.");
}

export default {
  tests: "slack.e2e.ts",
  output: ".e2e/slack",
  workers: 1,
  retries: 0,
  timeout: live ? 780_000 : 30_000,
  trace: "off",
  video: "off",
  targets: [
    { engine: web(), app: { url: live ? "https://app.slack.com" : "http://127.0.0.1:49007" } },
  ],
} satisfies E2EConfig;
