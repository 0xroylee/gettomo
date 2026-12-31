export const runtime = {
  paseo: "paseo",
  orca: "orca",
  herdr: "herdr",
  rex: "rex",
  alma: "alma",
  scripted: "scripted",
} as const;

export const preset = {
  manager: "manager",
  engineer: "engineer",
  custom: "custom",
} as const;

export const avatar = {
  off: "off",
  winkfold: {
    mixed: "winkfold",
    doodles: "winkfold:doodles",
    blocks: "winkfold:blocks",
    profiles: "winkfold:profiles",
    bloom: "winkfold:bloom",
    stamps: "winkfold:stamps",
    pixels: "winkfold:pixels",
    blots: "winkfold:blots",
    bauhaus: "winkfold:bauhaus",
  },
} as const;

export const status = {
  dispatching: "dispatching",
  running: "running",
  completed: "completed",
  failed: "failed",
  uncertain: "uncertain",
  needsAttention: "needs-attention",
} as const;

export const runStatus = {
  ...status,
  queued: "queued",
  blocked: "blocked",
  cancelled: "cancelled",
} as const;

export const rpcMethod = {
  runList: "runList",
  runCreate: "runCreate",
  runRetrieve: "runRetrieve",
  runResume: "runResume",
  runCancel: "runCancel",
  ensureTeam: "ensureTeam",
  sdkInfo: "sdkInfo",
  catalog: "catalog",
  ask: "ask",
  resume: "resume",
  thread: "thread",
  stop: "stop",
  ensureBot: "ensureBot",
  spaceAsk: "spaceAsk",
  spaceResume: "spaceResume",
  spaceThread: "spaceThread",
  spaceBriefing: "spaceBriefing",
} as const;
