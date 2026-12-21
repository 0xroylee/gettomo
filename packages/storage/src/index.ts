import { type AdapterDescriptor, defineAdapterPackage } from "@uragentfriends/core";

export { makeFileRegistry, PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from "./file-registry.ts";
export { makeSqliteLedger, SCHEMA_VERSION } from "./sqlite-ledger.ts";
export { makeRunQueue } from "./run-queue.ts";
export { makeProjectNotes, parseRemote } from "./project-notes.ts";

/** Storage adapters: editable friend and group files, and the SQLite task ledger (bun:sqlite). */
export const descriptor: AdapterDescriptor = defineAdapterPackage({
  kind: "storage",
  package: "@uragentfriends/storage",
  adapters: ["file-registry", "sqlite-ledger", "run-queue", "project-notes"],
});
