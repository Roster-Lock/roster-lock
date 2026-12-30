import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as pathJoin } from "node:path";
import { Command } from "commander";
import { EMPTY_ROSTER_DRAFT } from "@roster-lock/shared";
import { cloneJSON } from "@roster-lock/utils";
import { RosterLockV1Draft } from "@roster-lock/types";
import {
  setSuggestedSelectionCommand, removeSuggestedSelectionCommand,
} from "../../src/commands/engine/suggested-selection";
import { applySuggestionCommand } from "../../src/commands/selection/suggestion";

async function run(command: Command, args: Array<string>){
  process.exitCode = undefined;
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  for(const option of command.options) command.setOptionValue(option.attributeName(), option.defaultValue);
  await command.parseAsync(["node", command.name(), ...args]);
  const errors = errorSpy.mock.calls.map((call) => call.join(" "));
  vi.restoreAllMocks();
  return { errors, exitCode: process.exitCode };
}

describe("suggested selections", () => {
  let tempDir: string;
  let draftPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(pathJoin(tmpdir(), "rosterlock-suggested-"));
    draftPath = pathJoin(tempDir, "test.rosterlock.draft.json");
    const draft = cloneJSON(EMPTY_ROSTER_DRAFT);
    draft.stagedLock.engine.pieceDefinitions = {
      stage: { selectionStrategy: "shared", requires: [], pathVariables: [], assets: [] },
    };
    draft.stagedLock.rosters = { stage: [] };
    draft.stagedLock.selection.piece = {
      stage: {
        type: "normal",
        validation: { count: 1, unique: true, banList: [], customValidation: [] },
        mergeAlgorithm: { src: "old.js" },
      },
    };
    draft.stagedLock.selection.scriptDictionary = { "old.js": { content: "old" } };
    writeFileSync(draftPath, JSON.stringify(draft));
    mkdirSync(pathJoin(tempDir, "scripts/lib"), { recursive: true });
    writeFileSync(pathJoin(tempDir, "scripts/lib/vote.js"), "vote");
    writeFileSync(pathJoin(tempDir, "config.json"), JSON.stringify({
      validation: { count: 1, unique: true, banList: [], customValidation: [] },
      mergeAlgorithm: { src: "lib/vote.js" },
    }));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  function readLock(): RosterLockV1Draft["stagedLock"] {
    return (JSON.parse(readFileSync(draftPath, "utf-8")) as RosterLockV1Draft).stagedLock;
  }

  async function setVote(){
    return run(setSuggestedSelectionCommand, [
      "stage", "Vote", "--draft", draftPath,
      "--json", pathJoin(tempDir, "config.json"),
      "--description", "Most votes wins",
      "--script", pathJoin(tempDir, "scripts/lib/vote.js"),
      "--script-root", pathJoin(tempDir, "scripts"),
    ]);
  }

  it("adds a suggestion with scripts keyed relative to --script-root, then applies it", async () => {
    expect((await setVote()).errors).toEqual([]);
    expect(readLock().engine.suggestedSelections).toEqual({
      stage: {
        Vote: {
          description: "Most votes wins",
          config: {
            type: "normal",
            validation: { count: 1, unique: true, banList: [], customValidation: [] },
            mergeAlgorithm: { src: "lib/vote.js" },
          },
          scriptDictionary: { "lib/vote.js": { content: "vote" } },
        },
      },
    });

    expect((await run(applySuggestionCommand, ["stage", "Vote", "--draft", draftPath])).errors).toEqual([]);
    const lock = readLock();
    expect(lock.selection.piece.stage).toEqual(lock.engine.suggestedSelections!.stage.Vote.config);
    // Not removed without --remove-unused.
    expect(Object.keys(lock.selection.scriptDictionary).sort()).toEqual(["lib/vote.js", "old.js"]);
  });

  it("refuses a suggestion whose refs aren't in its own scripts", async () => {
    const { errors, exitCode } = await run(setSuggestedSelectionCommand, [
      "stage", "Vote", "--draft", draftPath, "--json", pathJoin(tempDir, "config.json"),
    ]);
    expect(exitCode).toBe(1);
    expect(errors.join("\n")).toMatch(/lib\/vote\.js is not in the suggestion's own scriptDictionary/);
  });

  it("refuses to apply over a script with different content", async () => {
    await setVote();
    const draft = JSON.parse(readFileSync(draftPath, "utf-8")) as RosterLockV1Draft;
    draft.stagedLock.selection.scriptDictionary["lib/vote.js"] = { content: "mine" };
    writeFileSync(draftPath, JSON.stringify(draft));

    const { errors, exitCode } = await run(applySuggestionCommand, ["stage", "Vote", "--draft", draftPath]);
    expect(exitCode).toBe(1);
    expect(errors.join("\n")).toMatch(/lib\/vote\.js/);
    expect(readLock().selection.scriptDictionary["lib/vote.js"].content).toBe("mine");
  });

  it("removes a suggestion, and the whole field once it's empty", async () => {
    await setVote();
    expect((await run(removeSuggestedSelectionCommand, ["stage", "Vote", "--draft", draftPath])).errors).toEqual([]);
    expect(readLock().engine.suggestedSelections).toBeUndefined();
  });
});
