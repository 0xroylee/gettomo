import { lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const keep = process.env["GETTOMO_KEEP_TEST_DIRS"] === "1";
let root: string | undefined;

// Bind the marker to this directory, so copying it into a replacement cannot authorize cleanup.
function transientMarker(dir: string) {
  const { dev, ino } = lstatSync(dir, { bigint: true });
  return join(dir, `.gettomo-transient-${basename(dir)}-${dev}-${ino}`);
}

function remove(owner: string, dir = owner) {
  try {
    if (realpathSync(dir) !== dir) {
      console.error(`Skipping test cleanup because the real path changed: ${dir}`);
      return;
    }
    if (!lstatSync(transientMarker(owner), { throwIfNoEntry: false })?.isFile()) return;
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") console.error(`Could not remove test directory ${dir} (${code})`);
  }
}

function createRoot() {
  const tmp = realpathSync(tmpdir());
  if (!keep) {
    for (const entry of readdirSync(tmp, { withFileTypes: true })) {
      const match = /^gtt-([1-9]\d{0,9})-[a-zA-Z0-9]{6}$/.exec(entry.name);
      if (!entry.isDirectory() || !match) continue;
      try {
        process.kill(Number(match[1]), 0);
      } catch (error) {
        // Permission errors and invalid PIDs do not establish that an owner has exited.
        if ((error as NodeJS.ErrnoException).code === "ESRCH") remove(join(tmp, entry.name));
      }
    }
  }
  // Keep Unix socket paths short on macOS.
  const dir = mkdtempSync(join(tmp, `gtt-${process.pid}-`));
  if (keep) console.error(dir);
  else {
    writeFileSync(transientMarker(dir), "", { flag: "wx" });
    process.once("exit", finishTestDirs);
  }
  return dir;
}

export function testDir(prefix: string) {
  if (!prefix || prefix === "." || prefix === ".." || basename(prefix) !== prefix)
    throw new Error("Expected a directory prefix");
  root ??= createRoot();
  return mkdtempSync(join(root, prefix));
}

export function removeTestDir(dir: string) {
  if (!root || dirname(dir) !== root || resolve(dir) !== dir)
    throw new Error("Expected a test directory");
  if (!keep) remove(root, dir);
}

export function finishTestDirs() {
  if (!root) return;
  if (!keep) remove(root);
  root = undefined;
}
