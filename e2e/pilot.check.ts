import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { pilot } from "./pilot.ts";

test("only the original owner, app and workspace can target a fresh pilot DM", () => {
  const home = mkdtempSync(join(tmpdir(), "browser-pilot-"));
  const env = { DOGFOOD_HOME: home, SLACK_APP_ID: "A1", SLACK_TEAM_ID: "T1", SLACK_OWNER_ID: "U1" };
  const db = new DatabaseSync(join(home, "pilot.db"));
  try {
    db.exec(
      "CREATE TABLE binding(id INTEGER PRIMARY KEY, scope TEXT); CREATE TABLE cases(id INTEGER);",
    );
    const bind = db.prepare("INSERT OR REPLACE INTO binding VALUES(1, ?)");
    const scope = (dm: string) =>
      JSON.stringify([env.SLACK_TEAM_ID, env.SLACK_APP_ID, env.SLACK_OWNER_ID, "U2", dm]);
    bind.run(scope("C1"));
    assert.throws(() => pilot(env), /Check the pilot/);
    bind.run(scope("D1"));
    assert.equal(pilot(env), "https://app.slack.com/client/T1/D1");
    for (const key of ["SLACK_APP_ID", "SLACK_TEAM_ID", "SLACK_OWNER_ID"]) {
      assert.throws(() => pilot({ ...env, [key]: "other" }), /Check the pilot/);
    }
    db.exec("INSERT INTO cases VALUES(1)");
    assert.throws(() => pilot(env), /Existing pilot case/);
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});
