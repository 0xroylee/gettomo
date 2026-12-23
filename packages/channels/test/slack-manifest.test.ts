import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { SLACK_APP_MANIFEST_YAML, slackManifestCreateUrl } from "../src/index.ts";

test("the bundled Slack manifest exactly matches the published manifest", () => {
  expect(SLACK_APP_MANIFEST_YAML).toBe(
    readFileSync(new URL("../../../docs/slack-manifest.yaml", import.meta.url), "utf8"),
  );
  expect(new URL(slackManifestCreateUrl()).searchParams.get("manifest_yaml")).toBe(
    SLACK_APP_MANIFEST_YAML,
  );
});
