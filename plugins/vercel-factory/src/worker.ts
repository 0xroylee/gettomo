import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { board, type MessageView, type ClaimedTask } from "@vercel/board";
import {
  approvalFor,
  configFor,
  delivery,
  digest,
  runtime,
  type Binding,
  type Input,
} from "./delivery.ts";

const awaiting = "awaiting_approval";
const completed = "completed";
const hold = "gettomo-review";
const worker = "gettomo";
const command = "gettomo plugin run vercel-factory --resume ";

function binding(file: string, id: string, key: string, input: Input, epoch: number) {
  const { once } = input;
  const prior = existsSync(file);
  if (!prior && (!once || epoch > 0))
    throw Error("Missing local binding. Check the host that first claimed this task.");
  const record: Binding = prior
    ? JSON.parse(readFileSync(file, "utf8"))
    : { key, id, runtime: input.runtime, token: randomBytes(32).toString("base64url") };
  if (record.key !== key || record.id !== id || (input.runtime && record.runtime !== input.runtime))
    throw Error("Task or configuration changed. Create a new approved task.");
  const save = () => {
    writeFileSync(file + ".tmp", JSON.stringify(record), { mode: 0o600 });
    renameSync(file + ".tmp", file);
  };
  if (
    !Object.values(runtime).includes(record.runtime) ||
    typeof record.token !== "string" ||
    !/^[\w-]{43}$/.test(record.token) ||
    (prior &&
      (!Number.isSafeInteger(record.epoch) || record.epoch! < 0 || record.epoch! > epoch)) ||
    (record.build !== undefined && (!Number.isSafeInteger(record.build) || record.build < 1))
  )
    throw Error("Invalid or stale local binding.");
  const review = record.review;
  if (
    (record.url !== undefined && (!review || typeof record.url !== "string")) ||
    (review !== undefined &&
      (!record.build ||
        !review ||
        review.branch !== "gettomo/board-" + key.slice(0, 20) ||
        ![review.tree, review.commit].every(
          (oid) => typeof oid === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid),
        ) ||
        typeof review.approval !== "string" ||
        !/^[a-f0-9]{16}$/.test(review.approval) ||
        typeof review.builder !== "string" ||
        typeof review.reviewer !== "string" ||
        review.builder === review.reviewer ||
        !Array.isArray(review.files) ||
        !review.files.every((f) => typeof f === "string")))
  )
    throw Error("Invalid local review.");
  return { record, save };
}

function heartbeat(claim: ClaimedTask, record: Binding, current: (claim: ClaimedTask) => boolean) {
  const abort = new AbortController();
  let renewing: Promise<void> | undefined;
  const renew = () => {
    if (!renewing)
      renewing = (async () => {
        abort.signal.throwIfAborted();
        const fresh = await claim.renew();
        if (!current(fresh) || fresh.epoch !== record.epoch) throw Error("Board task changed.");
      })()
        .catch((error) => {
          abort.abort();
          throw error;
        })
        .finally(() => {
          renewing = undefined;
        });
    return renewing;
  };
  const timer = setInterval(() => {
    void renew().catch(() => undefined);
  }, 10000);
  return { abort, renew, timer };
}

async function run(input: Input) {
  const dir = join(input.home, "plugins", "vercel-factory", "data");
  const config = configFor(dir);
  const { once, resume, approve } = input;
  if (
    once
      ? resume !== undefined ||
        approve !== undefined ||
        !input.runtime ||
        !Object.values(runtime).includes(input.runtime) ||
        input.channel !== config.channel
      : !resume ||
        !/^\d+$/.test(resume) ||
        input.runtime !== undefined ||
        input.channel !== undefined
  )
    throw Error(
      "Use --once with the configured channel and runtime, or --resume <task> [--approve <code>].",
    );
  const owner = board(
    config.team ? { team: config.team, ...(config.board ? { name: config.board } : {}) } : {},
  );
  const client = owner.as(worker);
  const actor = (await client.me()).actor;
  const eligible = (message: MessageView) =>
    message.channel === config.channel &&
    !message.deleted &&
    message.task?.owner === config.owner &&
    message.task.by === config.owner &&
    message.task.for === actor &&
    message.task.assignedBy?.actor === config.owner &&
    message.by.actor === config.owner;
  const next = async () => {
    let after: string | undefined;
    do {
      const page = await client.tasks.list({
        channel: config.channel,
        state: "ready",
        for: actor,
        ...(after ? { after } : {}),
      });
      const match = page.tasks.find((row) => eligible(row.message));
      if (match) return match.message;
      if (!page.tasks.length || page.cursor === after) break;
      after = page.cursor;
    } while (after);
    return null;
  };
  const message = resume ? (await client.thread(resume)).message : await next();
  if (!message) return { status: "idle", message: "No approved task assigned to GetTomo." };
  if (!eligible(message) || !message.task)
    throw Error("Task is not assigned by the trusted owner.");
  const id = message.id;
  const fingerprint = (m: MessageView) => digest([config, id, m.thread, m.revision, m.text]);
  const key = fingerprint(message);
  const file = join(dir, id + ".json");
  // Only one local process can use a saved claim token. SQLite releases the lock on exit.
  const lock = new Database(join(dir, id + ".lock.db"));
  try {
    lock.exec("BEGIN IMMEDIATE");
    const { record, save } = binding(file, id, key, input, message.task.epoch);
    const result = () => ({
      status: completed,
      url: record.url,
      message: "Verified pull request " + record.url,
    });
    if (message.task.state === completed && record.url && message.task.result === record.url)
      return result();
    if (approve !== undefined && (!record.review || approve !== approvalFor(record)))
      throw Error("Approval does not match the reviewed candidate.");
    const preview = () => {
      if (!record.review) throw Error("No verified review.");
      const approval = approvalFor(record);
      const { tree, branch, files, commit } = record.review;
      return {
        status: awaiting,
        approval,
        tree,
        commit,
        branch,
        files,
        task: id,
        message: [
          "Board task #" + id + " · " + config.repo + " · " + branch + " → " + config.base,
          ...files,
          "Checks and independent review passed for " + tree,
          "Inspect with git show " + commit,
          "Approve this PR locally with",
          command + id + " --approve " + approval,
        ].join("\n"),
      };
    };
    if (message.task.state === "blocked") {
      if (record.epoch !== message.task.epoch || message.task.blocked?.kind !== hold)
        throw Error("This task is on hold. Inspect the blocker on Board.");
      if (!approve) return preview();
      await owner.tasks.unblock(id);
    }
    // Save intent first. Retrying a held token returns the same claim after a lost reply.
    record.epoch = message.task.epoch;
    save();
    const claim = await client.tasks.claim(id, { token: record.token });
    const current = (c: ClaimedTask) => eligible(c.task) && fingerprint(c.task) === key;
    if (
      !current(claim) ||
      (claim.epoch !== record.epoch && claim.epoch !== (record.epoch ?? 0) + 1)
    ) {
      await claim.release();
      throw Error("Task changed while claiming it.");
    }
    // Board deduplicates a reply ID across repeated submissions, including from a second home.
    // The winning binding stays visible after the lease expires. Never disclose its claim token.
    const marker = digest(record.token);
    try {
      const started = await client.reply(id, {
        text: "GetTomo picked up this task on " + record.runtime + ".",
        id: "gettomo-start-" + digest(message.thread),
        labels: { "gettomo.run": marker },
        noSync: true,
      });
      if (started.labels["gettomo.run"] !== marker) {
        throw Error("Another host started this task. Resume it from the original GetTomo home.");
      }
    } catch (error) {
      await claim.release().catch(() => undefined);
      throw error;
    }
    record.epoch = claim.epoch;
    save();
    const { abort, renew, timer } = heartbeat(claim, record, current);
    const flow = delivery(input, config, record, save, renew, abort.signal);
    try {
      const recovered = (record.url || approve) && (await flow.recover());
      if (!recovered) {
        await flow.prepare(message.text);
        if (!approve) {
          const output = preview();
          await renew();
          await claim.block(
            "Change tested and independently reviewed. Awaiting local publication approval.",
            { kind: hold },
          );
          return output;
        }
        await flow.publish();
      }
      await renew();
      await client.reply(id, {
        text: "Tested and independently reviewed. " + record.url,
        id: "gettomo-" + key,
        noSync: true,
      });
      await renew();
      await claim.complete(record.url);
      return result();
    } catch (error) {
      if (!abort.signal.aborted && !approve && !record.url)
        await claim
          .block(
            "Check the local GetTomo run. Resolve the problem and unblock this task before resuming.",
            { kind: "needs_input" },
          )
          .catch(() => undefined);
      throw error;
    } finally {
      clearInterval(timer);
    }
  } finally {
    lock.close();
  }
}
try {
  console.log(JSON.stringify(await run(await Bun.stdin.json())));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Factory task failed.");
  process.exitCode = 1;
}
