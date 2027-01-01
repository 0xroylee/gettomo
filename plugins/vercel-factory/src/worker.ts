import { proposal, publicText } from "./proposal.ts";
import { setup, SetupError } from "./setup.ts";
import { parseArgs } from "node:util";
import { Database } from "bun:sqlite";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { board, type MessageView, type ClaimedTask } from "@vercel/board";
import {
  CheckHold,
  step,
  progress,
  approvalFor,
  branchFor,
  configFor,
  delivery,
  reviewedTarget,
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

const isOid = (oid: unknown) =>
  typeof oid === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid);

function binding(file: string, id: string, key: string, input: Input, epoch: number) {
  const { once } = input;
  const prior = existsSync(file);
  if (!prior && (!once || epoch > 0))
    throw Error("Missing local binding. Check the host that first claimed this task.");
  const record: Binding = prior
    ? JSON.parse(readFileSync(file, "utf8"))
    : { key, id, runtime: input.runtime, token: randomBytes(32).toString("base64url") };
  const savedRuntime: unknown = record.runtime;
  if (savedRuntime === "orca")
    throw Error("Orca support was removed in 0.7.0. This Factory task cannot resume on Paseo.");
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
    (record.attempt !== undefined &&
      (!Number.isSafeInteger(record.attempt) || record.attempt < 1)) ||
    (record.build !== undefined && (!Number.isSafeInteger(record.build) || record.build < 1))
  )
    throw Error("Invalid or stale local binding.");
  const review = record.review;
  if (
    (record.url !== undefined && (!review || typeof record.url !== "string")) ||
    (record.publication !== undefined && (!review || record.publication !== approvalFor(record))) ||
    (review !== undefined &&
      (!record.build ||
        !review ||
        review.branch !== branchFor(record) ||
        (review.replay !== undefined &&
          (!review.replay || !isOid(review.replay.tree) || !isOid(review.replay.onto))) ||
        !isOid(review.tree) ||
        !isOid(review.commit) ||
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

function heartbeat(
  claim: ClaimedTask,
  record: Binding,
  current: (claim: ClaimedTask) => boolean,
  dir: string,
) {
  const abort = new AbortController();
  // A later claim must never renew an abandoned builder's deadline.
  const lease = join(dir, randomUUID() + ".lease");
  abort.signal.addEventListener("abort", () => rmSync(lease, { force: true }));
  let renewing: Promise<void> | undefined;
  const renew = () => {
    if (!renewing)
      renewing = (async () => {
        abort.signal.throwIfAborted();
        const fresh = await claim.renew();
        abort.signal.throwIfAborted();
        if (!current(fresh) || fresh.epoch !== record.epoch) throw Error("Board task changed.");
        writeFileSync(lease + ".tmp", fresh.until + "\n" + process.pid, { mode: 0o600 });
        renameSync(lease + ".tmp", lease);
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
  return { abort, renew, timer, lease };
}

class OptionError extends Error {
  constructor() {
    super(
      "Use --once with --channel <name> and --runtime paseo, or --resume <task> [--approve <code>]. Edit public text separately on a held --resume with --pr-title, --summary, --observed or --limits. Omit private paths and credentials. Do not repeat or combine options from both modes.",
    );
  }
}

function parseInput({
  cli,
  home,
  runtime: host,
  args,
}: Pick<Input, "cli" | "home" | "runtime"> & { args: string[] }): Input {
  try {
    const { values, tokens } = parseArgs({
      args,
      tokens: true,
      options: {
        once: { type: "boolean" },
        channel: { type: "string" },
        resume: { type: "string" },
        approve: { type: "string" },
        "pr-title": { type: "string" },
        summary: { type: "string" },
        observed: { type: "string" },
        limits: { type: "string" },
      },
    });
    if (tokens.length !== Object.keys(values).length) throw new OptionError();
    const { once, channel, resume, approve, summary, observed, limits } = values;
    const edits = publicText({ title: values["pr-title"], summary, observed, limits });
    if (edits && (once || approve !== undefined)) throw new OptionError();
    if (
      once &&
      channel &&
      host &&
      Object.values(runtime).includes(host) &&
      resume === undefined &&
      approve === undefined
    )
      return { cli, home, once, channel, runtime: host };
    if (
      !once &&
      resume &&
      /^\d+$/.test(resume) &&
      host === undefined &&
      channel === undefined &&
      approve !== ""
    )
      return {
        cli,
        home,
        once: false,
        resume,
        ...(edits ? { edits } : {}),
        ...(approve === undefined ? {} : { approve }),
      };
  } catch {
    // Parser diagnostics can include private option values.
  }
  throw new OptionError();
}

async function run(input: Input) {
  const dir = join(input.home, "plugins", "vercel-factory", "data");
  const config = configFor(dir);
  const { once, resume, approve } = input;
  if (once && input.channel !== config.channel) throw new OptionError();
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
    if (
      input.edits &&
      (message.task.state !== "blocked" || record.publication || !record.review?.copy)
    )
      throw Error("Edit public text only on a reviewed task before publication.");
    const result = () => {
      progress(input, record, step.completed);
      return {
        status: completed,
        url: record.url,
        message: "Verified pull request " + record.url,
      };
    };
    if (message.task.state === completed && record.url && message.task.result === record.url)
      return result();
    if (approve !== undefined && (!record.review || approve !== approvalFor(record)))
      throw Error("Approval does not match the reviewed candidate.");
    const target = reviewedTarget(input, config, record);
    const refreshOnto = target && target.from !== target.baseHead ? target.baseHead : undefined;
    if (refreshOnto && (approve || input.edits || !resume))
      throw Error(
        "The base moved. Run " + command + id + " without approval to refresh checks and review.",
      );
    const preview = () => {
      if (!record.review) throw Error("No verified review.");
      const approval = approvalFor(record);
      const { tree, branch, files, commit } = record.review;
      const pr = proposal(record.review);
      return {
        status: awaiting,
        pr,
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
          ...(pr ? ["", "Proposed pull request", pr.title, "", pr.body] : []),
          "Approve this PR locally with",
          command + id + " --approve " + approval,
        ].join("\n"),
      };
    };
    if (message.task.state === "blocked") {
      if (record.blocker) throw Error(step.exhausted);
      if (record.epoch !== message.task.epoch || message.task.blocked?.kind !== hold) {
        progress(input, record, step.blocked);
        throw Error("This task is on hold. Inspect the blocker on Board.");
      }
      // An empty PR listing after an attempted write may be stale. A receipt
      // requires another lookup even when the previous resume returned a hold.
      if (!approve && !record.publication && !refreshOnto) {
        if (input.edits && record.review?.copy) {
          Object.assign(record.review.copy.edits, input.edits);
          save();
        }
        const output = preview();
        progress(input, record, step.approval);
        return output;
      }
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
    const { abort, renew, timer, lease } = heartbeat(claim, record, current, dir);
    // A failed check is safe to put back on hold. After authorizing a remote
    // write, leave the claim recoverable until GitHub can be reconciled.
    let awaitingReconciliation = !!record.publication;
    const verifyApproval = () => {
      if (digest(configFor(dir)) !== digest(config))
        throw Error("Factory configuration changed during publication. Review the new settings.");
      if (
        !approve ||
        approve !== approvalFor(record) ||
        approve !== approvalFor(JSON.parse(readFileSync(file, "utf8")))
      )
        throw Error("Local approval required. Inspect the current proposal before publishing.");
      return approve;
    };
    const flow = delivery(
      input,
      config,
      record,
      save,
      renew,
      abort.signal,
      lease,
      () => {
        // A receipt permits read-only reconciliation after a crash, never a new write.
        record.publication = verifyApproval();
        save();
        awaitingReconciliation = true;
      },
      refreshOnto,
    );
    try {
      const recovered = (record.url || record.publication || approve) && (await flow.recover());
      if (!recovered) {
        await flow.prepare(message.text);
        // Both the PR lookup and the branch preview succeeded. A subsequent
        // pre-write failure can safely return to the approval hold.
        awaitingReconciliation = false;
        if (!approve || approve !== approvalFor(record)) {
          const output = preview();
          await renew();
          await claim.block(
            "Change tested and independently reviewed. Awaiting local publication approval.",
            { kind: hold },
          );
          progress(input, record, step.approval);
          return output;
        }
        verifyApproval();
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
      if (abort.signal.aborted) progress(input, record, step.stopped);
      if (!abort.signal.aborted && !awaitingReconciliation && !record.url)
        await claim
          .block(
            approve && record.review
              ? "Publication stopped before a write. Inspect the local error before retrying approval."
              : error instanceof CheckHold
                ? error.message
                : record.blocker
                  ? step.exhausted
                  : "Check the local GetTomo run. Resolve the problem and unblock this task before resuming.",
            { kind: approve && record.review ? hold : "needs_input" },
          )
          .catch(() => undefined);
      throw error;
    } finally {
      clearInterval(timer);
      abort.abort();
    }
  } finally {
    lock.close();
  }
}
try {
  const input = await Bun.stdin.json();
  console.log(
    JSON.stringify(
      input.setup === true
        ? await setup(input)
        : await run({ ...parseInput(input), progress: input.progress === true }),
    ),
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : "Factory task failed.");
  process.exitCode = error instanceof OptionError || error instanceof SetupError ? 2 : 1;
}
