import { describe, it, expect } from "vitest";
import { cloneJSON } from "@roster-lock/utils";
import { RosterLockV1Config, RosterLockPiece } from "@roster-lock/types";

import { EMPTY_ROSTER_LOCK } from "../../src/match-lock-file/match-config/version-1/usage/empty-configs.js";
import { runSelection } from "../../src/match-lock-file/match-config/version-1/usage/validate-select/index.js";

function piece(id: string, requiredPieces: RosterLockPiece["requiredPieces"] = {}): RosterLockPiece {
  return {
    id,
    version: { logic: "a".repeat(64), media: "b".repeat(64), docs: "c".repeat(64) },
    humanInfo: { name: id, author: "author", url: "https://example.com" },
    downloadSources: [],
    pathVariables: {},
    requiredPieces,
  };
}

function lockWithMotifs(motifs: Array<RosterLockPiece>): RosterLockV1Config {
  const lock = cloneJSON(EMPTY_ROSTER_LOCK);
  lock.engine.pieceDefinitions["motif"] = {
    selectionStrategy: "mandatory", requires: ["font"], pathVariables: [], assets: [],
  };
  lock.engine.pieceDefinitions["font"] = {
    selectionStrategy: "on demand", requires: [], pathVariables: [], assets: [],
  };
  lock.rosters["motif"] = motifs;
  lock.rosters["font"] = [piece("@a/font")];
  return lock;
}

const noScripts = async () => { throw new Error("no scripts expected"); };

describe("runSelection: mandatory piece types", () => {
  it("selects every piece in the roster as a shared selection, with its expected requirements", async () => {
    const lock = lockWithMotifs([
      piece("@a/motif", { font: { expected: ["@a/font"], selectable: false } }),
    ]);
    const finalSelection = await runSelection(lock, {}, {}, noScripts);
    expect(finalSelection["motif"]).toEqual({
      type: "shared",
      value: [{
        id: "@a/motif",
        required: { font: { mandatory: [{ id: "@a/font", required: {} }], selectable: [] } },
      }],
    });
    // on demand pieces are only ever reached through a requirement
    expect(finalSelection["font"]).toBeUndefined();
  });

  it("is an empty shared selection for an empty roster", async () => {
    const finalSelection = await runSelection(lockWithMotifs([]), {}, {}, noScripts);
    expect(finalSelection["motif"]).toEqual({ type: "shared", value: [] });
  });

  it("still fails when the roster is missing", async () => {
    const lock = lockWithMotifs([]);
    delete (lock.rosters as Record<string, unknown>)["motif"];
    await expect(runSelection(lock, {}, {}, noScripts)).rejects.toThrow(/Missing roster for mandatory piece motif/);
  });
});
