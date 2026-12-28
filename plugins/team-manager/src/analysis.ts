import { status, type Agent } from "@gettomo/sdk";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { client, digest, type Setup } from "./work.ts";

export const teamName = "engineering";
export type ModelState = {
  // Existing plans already store the leader's quota reset here.
  retryAt?: number;
  fallbackRetryAt?: number;
  fallbackUsed?: string;
  fallbackUnavailable?: boolean;
};

function fallback(s: Setup) {
  try {
    const { agent, model } = JSON.parse(readFileSync(join(s.dataDir, "fallback.json"), "utf8"));
    if (typeof agent === "string" && agent && typeof model === "string" && model)
      return { agent, model };
  } catch {
    // No configuration means no permission to send data to another model.
  }
  return;
}

export function quotaReset(answer: string, now: number) {
  const message = answer.trim();
  const match =
    /^(?:⚠\s*)?Individual quota reached\.[^\n]*?Resets in (?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?\./i.exec(
      message,
    );
  if (match) {
    const seconds =
      Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
    if (seconds > 0 && seconds <= 31 * 86400) return now + seconds * 1000;
  }
  if (
    /^(?:⚠\s*)?(?:Individual quota reached\.|You(?:'|’)ve hit your usage limit\b|insufficient_quota\b)/i.test(
      message,
    )
  )
    return now + 15 * 60000;
  return;
}
export const paused = (state: ModelState) => (state.retryAt ?? 0) > Date.now();
export function modelNote(state: ModelState) {
  if (!paused(state)) return;
  if ((state.fallbackRetryAt ?? 0) > Date.now())
    return "Model quota reached on both models · Using available assessments.";
  if (state.fallbackUnavailable)
    return "Model quota reached · Backup unavailable. Using available assessments.";
  if (state.fallbackUsed) return "Backup analysis · " + state.fallbackUsed;
  return "Model quota reached · Priorities use available assessments.";
}

// Only explicit quota responses can hand off a request. Never duplicate an in-flight,
// permission-gated, refused or uncertain turn. Work execution always uses team.run.
export async function analyze(s: Setup, state: ModelState, prompt: string, key: string) {
  const backup = fallback(s);
  if (paused(state) && (!backup || (state.fallbackRetryAt ?? 0) > Date.now()))
    throw Error("Model quota reached");
  if (paused(state)) state.fallbackUnavailable = true;
  const tomo = client(s);
  const team = await tomo.teams.retrieve(teamName);
  async function ask(agent: Agent, backupTurn: boolean) {
    // Retry the same model with the same key, but never replay its old quota response
    // after the reset or collide with the original request in another agent's space.
    const reset = backupTurn ? state.fallbackRetryAt : state.retryAt;
    const idempotencyKey =
      !backupTurn && !reset ? key : "manager-" + digest([key, agent.name, agent.model, reset]);
    const first = await agent.ask(prompt, { idempotencyKey, timeoutMs: 45000 });
    const answer =
      first.status === status.running
        ? await tomo.agents.resume(first.id, { timeoutMs: 120000 })
        : first;
    if (answer.status !== status.completed && answer.status !== status.failed)
      throw Error("Review not settled");
    const retryAt = quotaReset(answer.result || answer.report.task.error || "", Date.now());
    if (retryAt) {
      if (backupTurn) state.fallbackRetryAt = retryAt;
      else state.retryAt = retryAt;
      return;
    }
    if (answer.status !== status.completed || !answer.result) throw Error("Review unavailable");
    return answer.result;
  }
  if (!paused(state)) {
    const answer = await ask(await tomo.agents.retrieve(team.lead), false);
    if (answer) return answer;
  }
  if (!backup || (state.fallbackRetryAt ?? 0) > Date.now()) throw Error("Model quota reached");
  state.fallbackUnavailable = true;
  if (backup.agent === team.lead || !team.members.includes(backup.agent))
    throw Error("Backup is not a teammate");
  const agent = await tomo.agents.retrieve(backup.agent);
  if (agent.model !== backup.model) throw Error("Backup model changed");
  const answer = await ask(agent, true);
  if (!answer) throw Error("Backup quota reached");
  state.fallbackUsed = agent.name + " · " + agent.model;
  delete state.fallbackUnavailable;
  return answer;
}
