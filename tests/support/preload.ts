import { afterAll } from "bun:test";
import { finishTestDirs } from "./tmp.ts";

// Bun test does not emit process.exit. A preloaded hook runs once across all files.
afterAll(finishTestDirs);
