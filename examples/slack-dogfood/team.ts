import { join } from "node:path";
import GetTomo, { type GetTomoOptions, type Run, status, type TeamDefinition } from "@gettomo/sdk";

export type Connection = Required<
  Pick<GetTomoOptions, "cwd" | "home" | "runtime" | "hostId" | "model" | "env">
>;
export const member = { alex: "alex", max: "max", luna: "luna" } as const;
const kind = { delegated: "delegated", synthesis: "synthesis" } as const;
export const team = {
  name: "dogfood",
  lead: member.alex,
  agents: {
    alex: "Always request synthesis. Delegate each investigation to Max and Luna independently, then synthesize their evidence, disagreement and a recommended next step. Read only. No edits, external writes or approvals.",
    max: "Trace the reported behavior to the relevant code. Give concrete evidence. Read only.",
    luna: "Independently check the claim, expected behavior and failure cases. Read only.",
  },
} satisfies TeamDefinition;

export function hasFinalAnswer(run: Run) {
  const completed = run.tasks.filter((t) => t.status === status.completed);
  return (
    run.result?.trim() &&
    [member.max, member.luna].every((name) =>
      completed.some((t) => t.agent === name && t.kind === kind.delegated),
    ) &&
    completed.some(
      (t) => t.agent === team.lead && t.kind === kind.synthesis && t.result === run.result,
    )
  );
}

export function investigators(options: Connection) {
  const tomo = new GetTomo({
    ...options,
    command: [join(import.meta.dir, "node_modules/.bin/gettomo")],
  });
  return {
    async start(goal: string, idempotencyKey: string) {
      const saved = await tomo.teams.create(team);
      return saved.run(goal, { wait: false, idempotencyKey, limit: 2 });
    },
    get: tomo.runs.retrieve,
    resume: (id: number) => tomo.runs.resume(id, { timeoutMs: 5000 }),
  };
}
