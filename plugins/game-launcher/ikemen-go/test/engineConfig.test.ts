import { describe, it, expect } from "vitest";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { RosterLockV1Config } from "@roster-lock/types";
import { IKEMEN_ENGINE_PIECE_DEFINITIONS, IKEMEN_ENGINE_CONFIG } from "../src/engineConfig";
import { gameConfigSchema } from "../src/engineConfig/gameConfigSchema";
import { DEMOCRACY_RANDOM_SCRIPT, IKEMEN_SUGGESTED_SELECTIONS } from "../src/engineConfig/suggestedSelections";
import { TEAM_MODE_SELECTION_COUNTS, validateSelectionCount } from "../src/selectionValidation";

// examples/mugen/roster-locks is built by examples/mugen/build-draft.sh, which
// drives config-editor-cli's CLI surface piece-by-piece rather than importing
// this file - it's meant to look like what a real engine-config author would
// run. This test is what keeps that hand-authored script and this plugin's
// own IKEMEN_ENGINE_PIECE_DEFINITIONS from drifting apart: if someone changes
// one without the other, a matchmaker comparing engine sections would stop
// accepting the example (and every real MUGEN roster built the same way).
const mugenLock: RosterLockV1Config = JSON.parse(
  readFileSync(join(__dirname, "../../../../examples/mugen/roster-locks/mugen-single.roster-lock.json"), "utf-8")
);

describe("IKEMEN_ENGINE_PIECE_DEFINITIONS", () => {
  it("matches examples/mugen's published engine.pieceDefinitions exactly", () => {
    expect(IKEMEN_ENGINE_PIECE_DEFINITIONS).toEqual(mugenLock.engine.pieceDefinitions);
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

// "./engine-config" is meant for Workers too (matchmakers compare against it,
// the roster-lock website builds rosters from it), so nothing it reaches may
// import a Node builtin. Walks its relative imports (type-only ones can't
// pull in runtime code).
describe("engine-config entry", () => {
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
    visit(join(__dirname, "../src/engineConfig/index.ts"));
    expect(offenders).toEqual([]);
  });
});

describe("the plugin", () => {
  // A matchmaker compares a roster's engine section to IKEMEN_ENGINE_CONFIG
  // itself; the plugin doesn't advertise a hash of it.
  it("doesn't carry an engineSha", async () => {
    const plugin = (await import("../src/index")).default as unknown as Record<string, unknown>;
    expect(plugin).not.toHaveProperty("engineSha");
    const packageJson = JSON.parse(readFileSync(join(__dirname, "../package.json"), "utf-8"));
    expect(packageJson["roster-lock"]).not.toHaveProperty("engineSha");
  });
});
