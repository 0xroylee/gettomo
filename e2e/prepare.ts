import { rmSync } from "node:fs";
import { join } from "node:path";
import { buildArchives, installArchives } from "../tests/integration/release-fixture.ts";

buildArchives();
const consumer = join(import.meta.dirname, "consumer");
// Rebuild the isolated install even when the tarballs have the same version.
rmSync(join(consumer, "node_modules"), { recursive: true, force: true });
installArchives(consumer, process.env);
