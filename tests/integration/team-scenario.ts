import { assignmentPlan } from "./scripted-cli.ts";

export const model = "codex/gpt-6.2-sol";
export const provider = {
  id: "codex",
  enabled: true,
  status: "ready",
  label: "Codex",
  models: [{ id: "gpt-6.2-sol", label: "Sol", isDefault: true, aliases: [] }],
};
export const team = {
  name: "engineering",
  lead: "alex",
  agents: {
    alex: "Coordinate the review.",
    max: "Review APIs.",
    luna: "Find missing tests.",
  },
};
export const goal = "Review this repository before release.";
export const scenario = {
  providers: [provider],
  replies: [
    { match: "## Final report", text: "Ship after fixing the API tests." },
    {
      match: goal,
      text: assignmentPlan([
        { member: "max", instructions: "Inspect API routes" },
        { member: "luna", instructions: "Check test coverage" },
      ]),
    },
    { match: "Inspect API routes", text: "Route needs validation." },
    { match: "Check test coverage", text: "Test the error case." },
  ],
};
