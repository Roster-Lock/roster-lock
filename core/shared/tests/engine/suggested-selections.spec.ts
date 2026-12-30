import { describe, it, expect } from "vitest";
import { cloneJSON } from "@roster-lock/utils";
import { RosterLockV1Config, SuggestedSelection } from "@roster-lock/types";

import { ROSTERLOCK_V1_CASTER_JSONSCHEMA } from "../../src/match-lock-file/match-config/version-1/lock/index.js";
import { EMPTY_ROSTER_LOCK } from "../../src/match-lock-file/match-config/version-1/usage/empty-configs.js";
import {
  applySuggestedSelection, computeScriptUsage, findMatchingSuggestion, findScriptConflicts,
  ScriptDictionaryConflictError, suggestionFromSelection, setSuggestedSelection, removeSuggestedSelection,
} from "../../src/match-lock-file/match-config/version-1/usage/suggested-selection/index.js";

function suggestion(overrides: Partial<SuggestedSelection["config"]> = {}, scripts: SuggestedSelection["scriptDictionary"] = {}): SuggestedSelection {
  return {
    config: {
      type: "normal",
      validation: { count: 1, unique: false, banList: [], customValidation: [] },
      ...overrides,
    },
    scriptDictionary: scripts,
  };
}

function buildLock(): RosterLockV1Config {
  const lock = cloneJSON(EMPTY_ROSTER_LOCK);
  lock.engine.pieceDefinitions = {
    character: { selectionStrategy: "personal", requires: [], pathVariables: [], assets: [] },
    stage: { selectionStrategy: "shared", requires: [], pathVariables: [], assets: [] },
    motif: { selectionStrategy: "mandatory", requires: [], pathVariables: [], assets: [] },
  };
  lock.rosters = { character: [], stage: [], motif: [] };
  lock.selection.piece = {
    character: cloneJSON(suggestion().config),
    stage: { ...cloneJSON(suggestion().config), mergeAlgorithm: { src: "vote.js" } },
  };
  lock.selection.scriptDictionary = { "vote.js": { content: "function main(){}" } };
  return lock;
}

function errorsFor(lock: RosterLockV1Config): string {
  const result = ROSTERLOCK_V1_CASTER_JSONSCHEMA.safeCast(lock);
  return result.valid ? "" : result.error.map((e) => e.message ?? "").join("\n");
}

describe("engine suggestedSelections validation", () => {
  it("is optional", () => {
    expect(errorsFor(buildLock())).toBe("");
  });

  it("accepts suggestions whose refs resolve in their own scriptDictionary", () => {
    const lock = buildLock();
    lock.engine.suggestedSelections = {
      character: { "1v1": suggestion(), "3v3": { ...suggestion({ validation: { count: 3, unique: false, banList: [], customValidation: [] } }), description: "Three each" } },
      stage: {
        Vote: suggestion({ mergeAlgorithm: { src: "lib/vote.js" } }, { "lib/vote.js": { content: "x" } }),
      },
    };
    expect(errorsFor(lock)).toBe("");
  });

  it("rejects a ref into the lock's scriptDictionary rather than the suggestion's", () => {
    const lock = buildLock();
    lock.engine.suggestedSelections = {
      stage: { Vote: suggestion({ mergeAlgorithm: { src: "vote.js" } }) },
    };
    expect(errorsFor(lock)).toMatch(/vote\.js is not in the suggestion's own scriptDictionary/);
  });

  it("rejects a shared piece suggestion without a merge algorithm", () => {
    const lock = buildLock();
    lock.engine.suggestedSelections = { stage: { Vote: suggestion() } };
    expect(errorsFor(lock)).toMatch(/must have a merge algorithm/);
  });

  it("rejects suggestions for unknown or unselected piece types", () => {
    const lock = buildLock();
    lock.engine.suggestedSelections = { weapon: { Any: suggestion() } };
    expect(errorsFor(lock)).toMatch(/weapon, which is not defined/);
    lock.engine.suggestedSelections = { motif: { Any: suggestion() } };
    expect(errorsFor(lock)).toMatch(/motif is mandatory/);
  });

  it("rejects a ban list", () => {
    const lock = buildLock();
    lock.engine.suggestedSelections = {
      character: { Any: suggestion({ validation: { count: 1, unique: false, banList: ["a"], customValidation: [] } }) },
    };
    expect(errorsFor(lock)).toMatch(/can't have a ban list/);
  });

  // nullable() wraps it in anyOf - null must take the null branch without the
  // custom keyword running against it.
  it("accepts suggestedSelections explicitly set to null", () => {
    const lock = buildLock();
    lock.engine.suggestedSelections = null as unknown as undefined;
    expect(errorsFor(lock)).toBe("");
  });

  it("rejects non-normal configs", () => {
    const lock = buildLock();
    lock.engine.suggestedSelections = {
      character: { Any: { config: { type: "game-controlled" }, scriptDictionary: {} } as never },
    };
    expect(errorsFor(lock)).not.toBe("");
  });
});

describe("applySuggestedSelection", () => {
  function lockWithStageSuggestions(){
    const lock = buildLock();
    lock.engine.suggestedSelections = {
      stage: {
        Vote: suggestion({ mergeAlgorithm: { src: "lib/vote.js" } }, {
          "lib/vote.js": { content: "import '/lib/shared.js'" },
          "lib/shared.js": { content: "shared" },
        }),
        Random: suggestion({ mergeAlgorithm: { src: "lib/random.js" } }, {
          "lib/random.js": { content: "random" },
          "lib/shared.js": { content: "shared" },
        }),
        Clash: suggestion({ mergeAlgorithm: { src: "vote.js" } }, {
          "vote.js": { content: "something else" },
        }),
      },
    };
    return lock;
  }

  it("replaces the config and merges scripts, without touching the original lock", () => {
    const lock = lockWithStageSuggestions();
    const applied = applySuggestedSelection(lock, "stage", "Vote");
    expect(applied.selection.piece.stage).toEqual(lock.engine.suggestedSelections!.stage.Vote.config);
    expect(Object.keys(applied.selection.scriptDictionary).sort()).toEqual(["lib/shared.js", "lib/vote.js", "vote.js"]);
    expect(lock.selection.scriptDictionary).toEqual({ "vote.js": { content: "function main(){}" } });
    expect(errorsFor(applied)).toBe("");
  });

  it("merges an identical script that's already there", () => {
    const lock = applySuggestedSelection(lockWithStageSuggestions(), "stage", "Vote");
    expect(() => applySuggestedSelection(lock, "stage", "Random")).not.toThrow();
    expect(() => applySuggestedSelection(lock, "stage", "Vote")).not.toThrow();
  });

  it("refuses a script with the same path and different content", () => {
    const lock = lockWithStageSuggestions();
    expect(findScriptConflicts(lock.selection.scriptDictionary, lock.engine.suggestedSelections!.stage.Clash.scriptDictionary))
      .toEqual(["vote.js"]);
    expect(() => applySuggestedSelection(lock, "stage", "Clash")).toThrow(ScriptDictionaryConflictError);
  });

  it("tells whether the current config is an exact copy", () => {
    let lock = lockWithStageSuggestions();
    expect(findMatchingSuggestion(lock, "stage")).toBeUndefined();
    lock = applySuggestedSelection(lock, "stage", "Vote");
    expect(findMatchingSuggestion(lock, "stage")).toBe("Vote");
    lock.selection.scriptDictionary["lib/shared.js"] = { content: "edited" };
    expect(findMatchingSuggestion(lock, "stage")).toBeUndefined();
  });
});

describe("computeScriptUsage", () => {
  function selectionWith(scripts: Array<string>){
    const lock = buildLock();
    for(const path of scripts) lock.selection.scriptDictionary[path] = { content: "" };
    return lock.selection;
  }
  const statuses = (usage: ReturnType<typeof computeScriptUsage>) => (
    Object.fromEntries(Object.entries(usage).map(([path, { status }]) => [path, status]))
  );

  it("without an import graph, only referenced scripts are known", () => {
    expect(computeScriptUsage(selectionWith(["lib.js"]))).toEqual({
      "vote.js": { status: "used", via: "config", referencedBy: [{ type: "piece-merge", pieceType: "stage" }], importedBy: [] },
      "lib.js": { status: "unknown", referencedBy: [], importedBy: [] },
    });
  });

  it("follows imports, and calls the rest unused once everything is traced", () => {
    const selection = selectionWith(["lib.js", "deep.js", "old.js"]);
    expect(statuses(computeScriptUsage(selection, {
      "vote.js": { imports: ["lib.js"], dynamic: false },
      "lib.js": { imports: ["deep.js"], dynamic: false },
      "deep.js": { imports: [], dynamic: false },
      "old.js": { imports: [], dynamic: false },
    }))).toEqual({ "vote.js": "used", "lib.js": "used", "deep.js": "used", "old.js": "unused" });
  });

  it("says whether a script is used by the config, by imports, or both, and by what", () => {
    const selection = selectionWith(["lib.js", "check.js", "old.js"]);
    selection.globalValidation = [{ src: "check.js" }];
    selection.piece.character = {
      type: "normal",
      validation: { count: 1, unique: false, banList: [], customValidation: [{ src: "lib.js" }] },
    };
    const usage = computeScriptUsage(selection, {
      "vote.js": { imports: ["lib.js"], dynamic: false },
      "check.js": { imports: [], dynamic: false },
      "lib.js": { imports: [], dynamic: false },
      // Unused, but still listed as an importer.
      "old.js": { imports: ["lib.js"], dynamic: false },
    });
    expect(usage["lib.js"]).toEqual({
      status: "used",
      via: "both",
      referencedBy: [{ type: "piece-validation", pieceType: "character", index: 0 }],
      importedBy: ["old.js", "vote.js"],
    });
    expect(usage["check.js"].via).toBe("config");
    expect(usage["check.js"].referencedBy).toEqual([{ type: "global-validation", index: 0 }]);
    expect(usage["old.js"]).toEqual({ status: "unused", referencedBy: [], importedBy: [] });
  });

  it("calls a script only reached through imports \"import\"", () => {
    const usage = computeScriptUsage(selectionWith(["lib.js"]), {
      "vote.js": { imports: ["lib.js"], dynamic: false },
      "lib.js": { imports: [], dynamic: false },
    });
    expect(usage["lib.js"].via).toBe("import");
  });

  it("a used script with untraceable imports makes the rest unknown", () => {
    const selection = selectionWith(["old.js"]);
    expect(computeScriptUsage(selection, {
      "vote.js": { imports: [], dynamic: true },
      "old.js": { imports: [], dynamic: false },
    })["old.js"].status).toBe("unknown");
    expect(computeScriptUsage(selection, {
      "vote.js": { imports: [], dynamic: false, error: "boom" },
      "old.js": { imports: [], dynamic: false },
    })["old.js"].status).toBe("unknown");
  });
});

describe("suggestionFromSelection", () => {
  function lockWithLib(){
    const lock = buildLock();
    lock.selection.scriptDictionary["lib.js"] = { content: "lib" };
    lock.selection.scriptDictionary["other.js"] = { content: "other" };
    lock.selection.piece.stage = {
      type: "normal",
      validation: { count: 1, unique: true, banList: ["@a/x"], customValidation: [] },
      mergeAlgorithm: { src: "vote.js" },
    };
    return lock;
  }

  it("takes the config, its scripts and what they import, minus the ban list", () => {
    const lock = lockWithLib();
    const { suggestion, complete, droppedBanList } = suggestionFromSelection(lock, "stage", {
      "vote.js": { imports: ["lib.js"], dynamic: false },
      "lib.js": { imports: [], dynamic: false },
    }, "Votes");
    expect(complete).toBe(true);
    expect(droppedBanList).toBe(true);
    expect(suggestion.description).toBe("Votes");
    expect(suggestion.config.validation.banList).toEqual([]);
    expect(Object.keys(suggestion.scriptDictionary).sort()).toEqual(["lib.js", "vote.js"]);

    // Round trip: saved, then applied, it's an exact copy (bar the ban list).
    let saved = setSuggestedSelection(lock, "stage", "Votes", suggestion);
    saved = applySuggestedSelection(saved, "stage", "Votes");
    expect(errorsFor(saved)).toBe("");
    expect(findMatchingSuggestion(saved, "stage")).toBe("Votes");

    expect(removeSuggestedSelection(saved, "stage", "Votes").engine.suggestedSelections).toBeUndefined();
  });

  it("isn't complete without a graph, or with untraceable imports", () => {
    const lock = lockWithLib();
    expect(suggestionFromSelection(lock, "stage").complete).toBe(false);
    expect(suggestionFromSelection(lock, "stage", { "vote.js": { imports: [], dynamic: true } }).complete).toBe(false);
  });

  it("refuses a piece type without a normal config", () => {
    expect(() => suggestionFromSelection(buildLock(), "motif")).toThrow(/normal selection config/);
  });
});
