import { describe, it, expect } from "vitest";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { RosterLockV1Config } from "@roster-lock/types";
import {
  assertSupportedTeamMode, resolveOfficialTeamMode, validateSelectionCount, validateGameConfig,
  resolveGameConfig,
} from "../src/selectionValidation";

const EXAMPLE_DIR = join(__dirname, "../../../../examples/mugen/roster-locks");
const DRAFT_PATH = join(EXAMPLE_DIR, "mugen.rosterlock.draft.json");
const draftRosterConfig: RosterLockV1Config = JSON.parse(readFileSync(DRAFT_PATH, "utf-8")).stagedLock;

function loadLock(mode: string): RosterLockV1Config {
  return JSON.parse(readFileSync(join(EXAMPLE_DIR, `mugen-${mode}.roster-lock.json`), "utf-8"));
}

// A copy of `lock` with `settings` merged into its gameConfig - the lock is authoritative for
// ikemen-go's match settings, so that's where every test puts them.
function withLockGameConfig(lock: RosterLockV1Config, settings: Record<string, unknown>): RosterLockV1Config {
  const copy = JSON.parse(JSON.stringify(lock)) as RosterLockV1Config;
  copy.gameConfig = { ...copy.gameConfig, ...settings } as never;
  return copy;
}

// The tag lock with its selection config re-registered in engine.officialSelections as "simul" -
// there's no published simul lock, since ikemen-go doesn't support the mode.
function simulTaggedLock(): RosterLockV1Config {
  const lock = loadLock("tag");
  lock.engine.officialSelections = lock.engine.officialSelections!.map(
    (entry) => entry.tag === "tag" ? { ...entry, tag: "simul" } : entry
  );
  return lock;
}

describe("assertSupportedTeamMode", () => {
  it("passes single/tag/turns through without throwing", () => {
    for(const mode of ["single", "tag", "turns"]) expect(() => assertSupportedTeamMode(mode)).not.toThrow();
  });

  it("names \"simul\" specifically as unsupported, not just unrecognized", () => {
    expect(() => assertSupportedTeamMode("simul")).toThrow(/doesn't support "simul" team mode yet/);
  });

  it("rejects anything that isn't an Ikemen team mode at all", () => {
    expect(() => assertSupportedTeamMode("battle-royale")).toThrow(/isn't a team mode ikemen-go recognizes/);
  });
});

describe("resolveOfficialTeamMode", () => {
  it("resolves a tag from engine.officialSelections", async () => {
    await expect(resolveOfficialTeamMode(loadLock("tag"))).resolves.toBe("tag");
    await expect(resolveOfficialTeamMode(loadLock("turns"))).resolves.toBe("turns");
    await expect(resolveOfficialTeamMode(loadLock("single"))).resolves.toBe("single");
  });

  it("throws for a selection config officially tagged \"simul\"", async () => {
    await expect(resolveOfficialTeamMode(simulTaggedLock())).rejects.toThrow(/doesn't support "simul"/);
  });

  it("returns undefined for an untagged custom selection config", async () => {
    const config = JSON.parse(JSON.stringify(draftRosterConfig)) as RosterLockV1Config;
    config.selection.piece.character.validation.count = [1, 2];
    await expect(resolveOfficialTeamMode(config)).resolves.toBeUndefined();
  });
});

describe("validateSelectionCount", () => {
  it("rejects a selection config allowing more than 1 character under \"single\"", () => {
    expect(validateSelectionCount("single", 3)).toEqual([
      expect.stringMatching(/"single" team mode expects exactly 1 character.*allows 3/),
    ]);
    expect(validateSelectionCount("single", [1, 3])).toEqual([expect.stringMatching(/"single"/)]);
  });

  it("accepts exactly 1 for \"single\"", () => {
    expect(validateSelectionCount("single", 1)).toEqual([]);
  });

  it("accepts anything within 1-4 for \"tag\"/\"turns\"", () => {
    expect(validateSelectionCount("tag", 3)).toEqual([]);
    expect(validateSelectionCount("turns", [1, 4])).toEqual([]);
  });

  it("rejects a \"tag\"/\"turns\" config that could exceed the 4-character cap", () => {
    expect(validateSelectionCount("tag", [1, 5])).toEqual([expect.stringMatching(/"tag"/)]);
    expect(validateSelectionCount("turns", "*")).toEqual([expect.stringMatching(/"turns"/)]);
  });
});

describe("validateGameConfig", () => {
  it("accepts the published example locks as they are", async () => {
    for(const mode of ["single", "tag", "turns"]){
      expect(await validateGameConfig({}, loadLock(mode)), mode).toEqual([]);
    }
  });

  it("refuses any room-level gameConfig - the lock decides", async () => {
    expect(await validateGameConfig({ rounds: 1 }, loadLock("tag")))
      .toEqual([expect.stringMatching(/a room can't set them \(got rounds\)/)]);
    expect(await validateGameConfig(undefined, loadLock("tag"))).toEqual([]);
  });

  it("flags a single + up-to-3-character selection config as incompatible", async () => {
    const config = withLockGameConfig(draftRosterConfig, { teamMode: "single" });
    // Not one of the registered counts, so there's no official tag to disagree with as well.
    config.selection.piece.character.validation.count = [1, 3];
    const problems = await validateGameConfig({}, config);
    expect(problems).toEqual([expect.stringMatching(/"single" team mode expects exactly 1 character/)]);
  });

  it("accepts tag/turns within the selection config's declared range", async () => {
    expect(await validateGameConfig({}, withLockGameConfig(loadLock("tag"), { teamMode: "tag" }))).toEqual([]);
    expect(await validateGameConfig({}, withLockGameConfig(loadLock("turns"), { teamMode: "turns" }))).toEqual([]);
  });

  it("rejects \"simul\" in gameConfig with the reason, not just an enum error", async () => {
    const problems = await validateGameConfig({}, withLockGameConfig(loadLock("tag"), { teamMode: "simul" }));
    expect(problems).toEqual([expect.stringMatching(/doesn't support "simul" team mode yet/)]);
  });

  it("requires teamMode", async () => {
    const config = withLockGameConfig(loadLock("tag"), {});
    delete (config.gameConfig as Record<string, unknown>).teamMode;
    expect(await validateGameConfig({}, config))
      .toEqual(["gameConfig.teamMode: required, but the lock doesn't set it"]);
  });

  it("refuses a teamMode that disagrees with the selection config's official tag", async () => {
    expect(await validateGameConfig({}, withLockGameConfig(loadLock("tag"), { teamMode: "turns" })))
      .toEqual([expect.stringMatching(/gameConfig\.teamMode is "turns".*registered in engine\.officialSelections as "tag"/)]);
  });

  it("rejects a selection config officially tagged \"simul\" without throwing", async () => {
    const problems = await validateGameConfig({}, simulTaggedLock());
    expect(problems.some((p) => /doesn't support "simul"/.test(p))).toBe(true);
  });

  it("checks gameConfig against the plugin's own schema, not the lock's engine.gameConfigSchema", async () => {
    const config = withLockGameConfig(loadLock("tag"), { rounds: 0 });
    // A lock can't loosen the rules by shipping a looser schema.
    config.engine.gameConfigSchema = { type: "object" };
    expect(await validateGameConfig({}, config))
      .toEqual([expect.stringMatching(/^gameConfig\.rounds:/)]);
    expect(await validateGameConfig({}, withLockGameConfig(loadLock("tag"), { roundTime: "forever" })))
      .toEqual([expect.stringMatching(/roundTime/)]);
    expect(await validateGameConfig({}, withLockGameConfig(loadLock("tag"), { teamMode: "not-a-mode" })))
      .toEqual([expect.stringMatching(/teamMode/)]);
    expect(await validateGameConfig({}, withLockGameConfig(loadLock("tag"), { lifeBar: 3 })))
      .toEqual(['gameConfig.lifeBar: ikemen-go has no "lifeBar" setting']);
  });

  it("runs a lock with no gameConfig at all on the plugin's schema defaults", async () => {
    const config = JSON.parse(JSON.stringify(loadLock("single"))) as RosterLockV1Config;
    delete config.gameConfig;
    expect(await validateGameConfig({}, config)).toEqual([]);
    expect(resolveGameConfig(config)).toEqual({ teamMode: "single", roundTime: -1, rounds: 3 });
  });

  it("allows at most one motif", async () => {
    const config = JSON.parse(JSON.stringify(loadLock("tag"))) as RosterLockV1Config;
    const stage = config.rosters.stage[0];
    config.rosters.motif = [{ ...stage, id: "@a/one" }];
    expect(await validateGameConfig({}, config)).toEqual([]);
    config.rosters.motif.push({ ...stage, id: "@a/two" });
    expect(await validateGameConfig({}, config))
      .toEqual([expect.stringMatching(/one motif per match.*@a\/one, @a\/two/)]);
  });

  it("takes the lock's teamMode as-is for an untagged custom selection config", async () => {
    const config = withLockGameConfig(draftRosterConfig, { teamMode: "tag" });
    config.selection.piece.character.validation.count = [1, 2];
    expect(await validateGameConfig({}, config)).toEqual([]);
  });
});
