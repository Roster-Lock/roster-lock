import { describe, it, expect } from "vitest";
import { cloneJSON } from "@roster-lock/utils";
import { RosterLockV1Config, RosterLockPiece, EngineSelectionStrategy, Count } from "@roster-lock/types";

import { ROSTERLOCK_V1_CASTER_JSONSCHEMA } from "../../src/match-lock-file/match-config/version-1/lock/index.js";
import { EMPTY_ROSTER_LOCK } from "../../src/match-lock-file/match-config/version-1/usage/empty-configs.js";

function piece(id: string): RosterLockPiece {
  return {
    id,
    version: { logic: Buffer.from(id).toString("hex").padEnd(64, "0"), media: "b".repeat(64), docs: "c".repeat(64) },
    humanInfo: { name: id, author: "author", url: "https://example.com" },
    downloadSources: [`https://example.com/${id}.tar`],
    pathVariables: {},
    requiredPieces: {},
  };
}

function pieces(n: number){
  return Array.from({ length: n }, (_, i) => piece(`@a/piece${i}`));
}

function lockWith(
  strategy: EngineSelectionStrategy, count: Count | undefined, roster: Array<RosterLockPiece>,
): RosterLockV1Config {
  const lock = cloneJSON(EMPTY_ROSTER_LOCK);
  lock.engine.pieceDefinitions["motif"] = {
    selectionStrategy: strategy, requires: [], pathVariables: [], assets: [],
    ...(count === undefined ? {} : { count }),
  };
  lock.rosters["motif"] = roster;
  return lock;
}

function isValid(lock: RosterLockV1Config){
  return ROSTERLOCK_V1_CASTER_JSONSCHEMA.safeCast(lock).valid;
}

function castError(lock: RosterLockV1Config): string {
  const result = ROSTERLOCK_V1_CASTER_JSONSCHEMA.safeCast(lock);
  if(result.valid) throw new Error("expected the lock to be refused");
  return result.error.map((e) => e.message ?? "").join("\n");
}

describe("engine piece count", () => {
  it("is optional - a mandatory roster without it can list any number", () => {
    expect(isValid(lockWith("mandatory", undefined, pieces(3)))).toBe(true);
  });

  it("\"*\" allows any number", () => {
    expect(isValid(lockWith("mandatory", "*", pieces(0)))).toBe(true);
    expect(isValid(lockWith("mandatory", "*", pieces(3)))).toBe(true);
  });

  it("a number means exactly that many", () => {
    expect(isValid(lockWith("mandatory", 2, pieces(2)))).toBe(true);
    expect(castError(lockWith("mandatory", 2, pieces(1)))).toMatch(/lists 1 pieces, but the engine expects exactly 2/);
    expect(castError(lockWith("mandatory", 2, pieces(3)))).toMatch(/lists 3 pieces, but the engine expects exactly 2/);
  });

  it("a range bounds it on both ends", () => {
    for(const n of [0, 1]) expect(isValid(lockWith("mandatory", [0, 1], pieces(n)))).toBe(true);
    expect(castError(lockWith("mandatory", [0, 1], pieces(2)))).toMatch(/lists 2 pieces, but the engine expects 0 to 1/);
    expect(castError(lockWith("mandatory", [1, 2], pieces(0)))).toMatch(/expects 1 to 2/);
  });

  it("a range with a \"*\" maximum only has a minimum", () => {
    expect(isValid(lockWith("mandatory", [1, "*"], pieces(5)))).toBe(true);
    expect(castError(lockWith("mandatory", [1, "*"], pieces(0)))).toMatch(/expects at least 1/);
  });

  it("is refused on piece types that aren't mandatory", () => {
    for(const strategy of ["personal", "shared", "on demand"] as const){
      expect(castError(lockWith(strategy, 1, []))).toMatch(/only allowed on "mandatory" piece types/);
    }
  });

  it("must be a valid Count", () => {
    expect(isValid(lockWith("mandatory", 0, []))).toBe(false);
    expect(isValid(lockWith("mandatory", [2, 1], pieces(1)))).toBe(false);
    expect(isValid(lockWith("mandatory", [-1, 1], []))).toBe(false);
  });
});
