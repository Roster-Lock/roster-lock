// Writes ../roster-lock.json from ../pieces.
//   pnpm build-lock                 (sources on http://localhost:7442)
//   DOWNLOAD_URL=https://... pnpm build-lock
import { writeFileSync } from "node:fs";
import { buildLock } from "./lock.js";
import { EXAMPLE_DIR, LOCK_FILE } from "./paths.js";

const lock = await buildLock(process.env.DOWNLOAD_URL || undefined);
writeFileSync(LOCK_FILE, JSON.stringify(lock, null, 2) + "\n");
console.log(`wrote ${LOCK_FILE.replace(EXAMPLE_DIR + "/", "")}: ${lock.rosters.character!.length} characters, ${lock.rosters.stage!.length} stages`);
