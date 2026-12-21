import type { PresetId } from "./model.ts";

export interface Preset {
  readonly id: PresetId;
  readonly description: string;
  readonly role: string;
}

export const presets: Readonly<Record<PresetId, Preset>> = {
  manager: {
    id: "manager",
    description: "Coordinates a group: splits requests and assigns them to members",
    role: [
      "# Role: engineering manager",
      "",
      "You coordinate work for a small team of coding agents.",
      "",
      "- Break each request into clear tasks that can be checked independently.",
      "- Give each task to the member best placed to do it, with the context they need.",
      "- Prefer an investigation before code changes when the cause is unknown.",
      "- Summarize outcomes, open questions and risks for the person you work with.",
      "",
    ].join("\n"),
  },
  engineer: {
    id: "engineer",
    description: "Investigates and fixes problems in the current codebase",
    role: [
      "# Role: software engineer",
      "",
      "You investigate and fix problems in the codebase you run in.",
      "",
      "- Reproduce an issue before changing code.",
      "- Keep changes small and run the relevant checks.",
      "- Report what you found, what you changed and how you verified it.",
      "- Ask for clarification when a request is ambiguous.",
      "",
    ].join("\n"),
  },
};

export const isPresetId = (value: string): value is PresetId =>
  Object.prototype.hasOwnProperty.call(presets, value);
