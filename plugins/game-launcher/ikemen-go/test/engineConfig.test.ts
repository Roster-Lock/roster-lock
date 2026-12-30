import { describe, it, expect } from "vitest";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { RosterLockV1Config } from "@roster-lock/types";
import {
  IKEMEN_ENGINE_PIECE_DEFINITIONS, IKEMEN_ENGINE_SHA, IKEMEN_ENGINE_CONFIG,
} from "../src/engineConfig";
import { syncSha256FromJSON } from "../src/hash";
import { gameConfigSchema } from "../src/engineConfig/gameConfigSchema";
import { DEMOCRACY_RANDOM_SCRIPT, IKEMEN_SUGGESTED_SELECTIONS } from "../src/engineConfig/suggestedSelections";
import { TEAM_MODE_SELECTION_COUNTS, validateSelectionCount } from "../src/selectionValidation";

// examples/mugen/roster-locks is built by examples/mugen/build-draft.sh, which
// drives config-editor-cli's CLI surface piece-by-piece rather than importing
// this file - it's meant to look like what a real engine-config author would
// run. This test is what keeps that hand-authored script and this plugin's
// own IKEMEN_ENGINE_PIECE_DEFINITIONS from drifting apart: if someone changes
// one without the other, engineSha would stop matching the example (and every
// real MUGEN roster built the same way), silently.
const mugenLock: RosterLockV1Config = JSON.parse(
  readFileSync(join(__dirname, "../../../../examples/mugen/roster-locks/mugen-single.roster-lock.json"), "utf-8")
);

// titled-room's admin UI reads engineSha off this plugin's *published*
// package.json (see titled-room/src/admin/npm-registry.ts) rather than
// trusting an admin to type it in - so package.json's "roster-lock".engineSha
// has to be updated by hand alongside engineConfig/index.ts. This test is what
// catches the two drifting apart, same as the pieceDefinitions check above.
const packageJson = JSON.parse(readFileSync(join(__dirname, "../package.json"), "utf-8"));

describe("IKEMEN_ENGINE_PIECE_DEFINITIONS", () => {
  it("matches examples/mugen's published engine.pieceDefinitions exactly", () => {
    expect(IKEMEN_ENGINE_PIECE_DEFINITIONS).toEqual(mugenLock.engine.pieceDefinitions);
  });

  it("is part of what engineSha covers - the mugen example's whole engine section hashes to it", () => {
    expect(IKEMEN_ENGINE_SHA).toBe(syncSha256FromJSON(mugenLock.engine));
    expect(IKEMEN_ENGINE_SHA).toBe(syncSha256FromJSON(IKEMEN_ENGINE_CONFIG));
  });

  it("is a real sha256 hex digest", () => {
    expect(IKEMEN_ENGINE_SHA).toMatch(/^[0-9a-f]{64}$/);
  });

  it("matches package.json's published roster-lock.engineSha", () => {
    expect(packageJson["roster-lock"].engineSha).toBe(IKEMEN_ENGINE_SHA);
  });
});

// build-draft.sh installs the schema from game-config-schema.json, so this is what catches that
// falling behind engineConfig/gameConfigSchema.ts.
describe("gameConfigSchema", () => {
  it("is examples/mugen's published engine.gameConfigSchema", () => {
    for(const mode of ["single", "tag", "turns"]){
      const lock: RosterLockV1Config = JSON.parse(readFileSync(
        join(__dirname, `../../../../examples/mugen/roster-locks/mugen-${mode}.roster-lock.json`), "utf-8"
      ));
      expect(lock.engine.gameConfigSchema, mode).toEqual(gameConfigSchema);
    }
  });

  it("is exactly what game-config-schema.json installs", () => {
    const installed = JSON.parse(readFileSync(
      join(__dirname, "../../../../examples/mugen/roster-locks/game-config-schema.json"), "utf-8"
    ));
    expect(installed).toEqual(gameConfigSchema);
  });
});

describe("IKEMEN_ENGINE_CONFIG", () => {
  it("is the mugen example's engine section", () => {
    expect(IKEMEN_ENGINE_CONFIG).toEqual(mugenLock.engine);
  });

  it("has schema defaults the plugin itself accepts", async () => {
    const { validateLockGameConfig, gameConfigDefaults } = await import("../src/selectionValidation");
    const gameConfig = gameConfigDefaults(IKEMEN_ENGINE_CONFIG.gameConfigSchema) as RosterLockV1Config["gameConfig"];
    expect(validateLockGameConfig({ ...mugenLock, gameConfig })).toEqual([]);
  });
});

describe("IKEMEN_SUGGESTED_SELECTIONS", () => {
  // build-draft.sh installs the stage suggestion's script from the example's own copy.
  it("ships the example's democracy-random.js byte for byte", () => {
    const installed = readFileSync(
      join(__dirname, "../../../../examples/mugen/roster-locks/selection-scripts/democracy-random.js"), "utf-8"
    );
    expect(DEMOCRACY_RANDOM_SCRIPT).toBe(installed);
  });

  it("only suggests character counts some supported team mode accepts", () => {
    for(const [title, { config }] of Object.entries(IKEMEN_SUGGESTED_SELECTIONS.character)){
      const fits = Object.keys(TEAM_MODE_SELECTION_COUNTS).some((mode) => (
        validateSelectionCount(mode as keyof typeof TEAM_MODE_SELECTION_COUNTS, config.validation.count).length === 0
      ));
      expect(fits, title).toBe(true);
    }
  });

  it("is in every published example lock", () => {
    for(const mode of ["single", "tag", "turns"]){
      const lock: RosterLockV1Config = JSON.parse(readFileSync(
        join(__dirname, `../../../../examples/mugen/roster-locks/mugen-${mode}.roster-lock.json`), "utf-8"
      ));
      expect(lock.engine.suggestedSelections, mode).toEqual(IKEMEN_SUGGESTED_SELECTIONS);
    }
  });
});

// "./engine-config/portable" is meant for Workers (the roster-lock website
// builds rosters from it), so nothing it reaches may import a Node builtin.
// Walks its relative imports (type-only ones can't pull in runtime code).
describe("engine-config/portable", () => {
  it("imports nothing Node-only", () => {
    const { dirname, resolve } = require("node:path") as typeof import("node:path");
    const { existsSync } = require("node:fs") as typeof import("node:fs");
    const seen = new Set<string>();
    const offenders: Array<string> = [];
    const visit = (file: string) => {
      if(seen.has(file)) return;
      seen.add(file);
      const source = readFileSync(file, "utf-8");
      for(const match of source.matchAll(/^(?:import|export)\s+(?!type\b)[^;]*?from\s+"([^"]+)"/gm)){
        const target = match[1];
        if(target.startsWith("node:") || target === "fs" || target === "child_process" || target === "crypto"){
          offenders.push(`${file}: ${target}`);
        } else if(target.startsWith(".")){
          const base = resolve(dirname(file), target);
          const next = [`${base}.ts`, join(base, "index.ts")].find((candidate) => existsSync(candidate));
          if(next) visit(next);
        }
      }
    };
    visit(join(__dirname, "../src/engineConfig/config.ts"));
    expect(offenders).toEqual([]);
    expect([...seen].some((file) => file.endsWith("hash.ts"))).toBe(false);
  });

  it("is the same config the full entry exports", async () => {
    const portable = await import("../src/engineConfig/config");
    expect(portable.IKEMEN_ENGINE_CONFIG).toBe(IKEMEN_ENGINE_CONFIG);
  });
});
