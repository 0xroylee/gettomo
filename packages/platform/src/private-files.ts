import { randomUUID } from "node:crypto";
import { closeSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";

export const PRIVATE_DIR_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

/** Replace a file atomically using an exclusive, private temporary file in the same directory. */
export function writePrivateFileAtomic(path: string, text: string): void {
  const temp = path + "." + randomUUID() + ".tmp";
  const fd = openSync(temp, "wx", PRIVATE_FILE_MODE);
  try {
    try {
      writeFileSync(fd, text);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}
