import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function pilot(env: NodeJS.ProcessEnv = process.env) {
  const home = env["DOGFOOD_HOME"];
  if (!home || !isAbsolute(home))
    throw new Error("Start the listener with a fresh, absolute DOGFOOD_HOME first.");
  const db = new DatabaseSync(join(home, "pilot.db"), { readOnly: true });
  try {
    const binding = db.prepare("SELECT scope FROM binding WHERE id=1").get();
    const [team, app, owner, , channel] = JSON.parse(String(binding?.["scope"]));
    if (
      !/^T[A-Z0-9]+$/.test(team) ||
      !/^D[A-Z0-9]+$/.test(channel) ||
      !/^A[A-Z0-9]+$/.test(app) ||
      !/^[UW][A-Z0-9]+$/.test(owner) ||
      team !== env["SLACK_TEAM_ID"] ||
      app !== env["SLACK_APP_ID"] ||
      owner !== env["SLACK_OWNER_ID"]
    ) {
      throw new Error("Check the pilot workspace, app and owner IDs.");
    }
    if (db.prepare("SELECT 1 FROM cases LIMIT 1").get()) {
      throw new Error("Existing pilot case found. Inspect it before sending another DM.");
    }
    return `https://app.slack.com/client/${team}/${channel}`;
  } finally {
    db.close();
  }
}
