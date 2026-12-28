import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "@e2e-dev/web";
import { expect } from "e2e";

type Fixture = {
  message: { ts: string; text: string };
  delivered: string;
  blocks: [{ text: { text: string } }, { elements: Action[] }];
  selection: string;
};
const raw = process.env["DOGFOOD_FIXTURE"];
const fixture: Fixture | undefined = raw ? JSON.parse(raw) : undefined;
const choice = {
  resolved: "Resolved",
  followup: "Needs follow-up",
  incorrect: "Incorrect",
} as const;
const caseId = "DOG-001";
const question =
  "investigate DOG-007. Read docs/sdk.md and examples/slack-dogfood/README.md. Have Max and Luna independently check how to inspect a paused team run. Use relative paths. Read only.";

function readPilot(...args: string[]) {
  const output = execFileSync("bun", ["--no-env-file", "main.ts", ...args], {
    cwd: join(process.cwd(), "../examples/slack-dogfood"),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(output);
}

type Action = { text: { text: string }; action_id: string; value: string };
const escape = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
function threadFixture({ message, delivered, blocks }: Fixture) {
  const buttons = blocks[1].elements
    .map(
      (item: Action) =>
        `<button value="${escape(item.action_id)}:${escape(item.value)}">${escape(item.text.text)}</button>`,
    )
    .join("");
  return `<article data-item-key="${escape(message.ts)}">${escape(message.text)}
    <button onclick="document.querySelector('section').hidden=false">1 reply</button></article>
    <section hidden data-item-key="${escape(delivered)}">${escape(blocks[0].text.text)}
      <div onclick="document.querySelector('output').textContent=event.target.value">${buttons}</div>
      <output></output></section>`;
}

test(
  fixture ? "simulated Slack thread and feedback" : "live Slack owner DM and feedback",
  async ({ app, browser, screen }) => {
    if (fixture) {
      await browser.route("**/thread", (route) =>
        route.fulfill({ contentType: "text/html; charset=utf-8", body: threadFixture(fixture) }),
      );
      await app.open("/thread");
    } else {
      const { pilot } = await import("./pilot.ts");
      const url = pilot();
      console.log(
        "Sign in as the pilot owner in Chromium and open the GetTomo Pilot DM. The test sends one request.",
      );
      await browser.goto(url);
      await expect(browser).toHaveURL(url, { timeout: 300_000 });
      const composer = screen.getByRole("textbox", /Message GetTomo Pilot/i);
      await expect(composer).toBeVisible({ timeout: 60_000 });
      await expect(composer).toHaveText("");
      await expect(browser).toHaveURL(pilot());
      await composer.fill(question);
      await expect(composer).toHaveText(question);
      expect(pilot()).toBe(url);
      await expect(browser).toHaveURL(url);
      const day = new Date().toISOString().slice(0, 10);
      await composer.press("Enter");
      await expect
        .poll(
          () => {
            const today = new Date().toISOString().slice(0, 10);
            return (
              readPilot("report", day).delivered ||
              (day !== today && readPilot("report", today).delivered)
            );
          },
          { timeout: 240_000, intervals: [2000] },
        )
        .toBe(1);
    }

    const record = readPilot("show", caseId);
    expect(record.tasks).toHaveLength(4);
    expect(record.feedback).toBeNull();
    const row = (stamp: string) => browser.locator(`[data-item-key="${stamp}"]`);
    const root = row(record.root);
    await expect(root).toContainText(fixture?.message.text ?? question);
    await root.getByRole("button", /\b1 reply\b/i).tap();
    const reply = row(record.posted);
    await expect(reply).toHaveCount(1);
    const label = `${caseId} · Run #${record.run_id}`;
    await expect(reply).toContainText(label);
    await expect(screen.getByText(label, { exact: false })).toHaveCount(1);
    for (const button of Object.values(choice))
      await expect(reply.getByRole("button", button)).toBeVisible();
    if (fixture) {
      await reply.getByRole("button", choice.resolved).tap();
      const selected = reply.getByRole("status");
      await expect(selected).toHaveText("dogfood.resolved:" + caseId);
      writeFileSync(fixture.selection, (await selected.textContent())!, {
        flag: "wx",
        mode: 0o600,
      });
    } else {
      console.log("Choose your own feedback on the Slack reply now.");
      await expect
        .poll(() => Object.hasOwn(choice, readPilot("show", caseId).feedback), {
          timeout: 120_000,
          intervals: [2000],
        })
        .toBe(true);
      const daily = readPilot("report", new Date(record.created).toISOString().slice(0, 10));
      expect(daily).toMatchObject({ total: 1, delivered: 1, unrated: 0, unconfirmed: 0 });
    }
  },
);
