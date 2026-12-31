import { type AdapterDescriptor, defineAdapterPackage } from "@gettomo/core";

export {
  editProfileFile,
  installSkill,
  makeFileRegistry,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
} from "./file-registry.ts";
export { makeSqliteLedger, SCHEMA_VERSION } from "./sqlite-ledger.ts";
export { makeRunQueue } from "./run-queue.ts";
export { makeProjectNotes, parseRemote, inspectProjectNotes } from "./project-notes.ts";

/** Storage adapters: editable friend and group files, and the SQLite task ledger (bun:sqlite). */
export const descriptor: AdapterDescriptor = defineAdapterPackage({
  kind: "storage",
  package: "@gettomo/storage",
  adapters: ["file-registry", "sqlite-ledger", "run-queue", "project-notes"],
});
export {
  homeConfigPath,
  readHomeConfig,
  readHomeConfigSync,
  writeHomeConfig,
} from "./home-config.ts";
export { makeMonitorStore } from "./monitors.ts";
