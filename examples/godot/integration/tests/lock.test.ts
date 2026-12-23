import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { buildLock } from "../src/lock.js";
import { LOCK_FILE } from "../src/paths.js";

describe("roster-lock.json", () => {
  it("matches the pieces (after changing pieces/, run pnpm build-lock)", async () => {
    const committed = JSON.parse(readFileSync(LOCK_FILE, "utf8"));
    const source: string = committed.rosters.character[0].downloadSources[0];
    const downloadUrl = source.slice(0, source.indexOf("/pieces/"));
    expect(committed).toEqual(JSON.parse(JSON.stringify(await buildLock(downloadUrl))));
  });

  it("carries every piece's picture, small enough for humanInfo.image", () => {
    const committed = JSON.parse(readFileSync(LOCK_FILE, "utf8"));
    for (const piece of [...committed.rosters.character, ...committed.rosters.stage]) {
      expect(piece.humanInfo.image).toMatch(/^data:image\/png;base64,/);
      expect(piece.humanInfo.image.length).toBeLessThanOrEqual(64 * 1024);
    }
  });
});
