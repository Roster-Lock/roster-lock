import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as pathJoin } from "node:path";
import { Command } from "commander";
import { EMPTY_ROSTER_DRAFT } from "@roster-lock/shared";
import { cloneJSON } from "@roster-lock/utils";
import { RosterLockV1Draft } from "@roster-lock/types";
import { setGameConfigSchemaCommand } from "../../src/commands/engine/game-config-schema";
import { gameConfigSetCommand } from "../../src/commands/game-config";

async function run(command: Command, args: Array<string>){
  process.exitCode = undefined;
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  // commander keeps option values on the command between parses.
  for(const option of command.options) command.setOptionValue(option.attributeName(), option.defaultValue);
  await command.parseAsync(["node", command.name(), ...args]);
  const errors = errorSpy.mock.calls.map((call) => call.join(" "));
  vi.restoreAllMocks();
  return { errors, exitCode: process.exitCode };
}

const SCHEMA = {
  type: "object",
  properties: {
    rounds: { type: "integer", minimum: 1, default: 3 },
    mode: { type: "string", enum: ["single", "tag"], default: "single" },
  },
  required: ["rounds", "mode"],
  additionalProperties: false,
};

describe("game config", () => {
  let tempDir: string;
  let draftPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(pathJoin(tmpdir(), "rosterlock-game-config-"));
    draftPath = pathJoin(tempDir, "test.rosterlock.draft.json");
    writeFileSync(draftPath, JSON.stringify(cloneJSON(EMPTY_ROSTER_DRAFT)));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  function readLock(): RosterLockV1Draft["stagedLock"] {
    return (JSON.parse(readFileSync(draftPath, "utf-8")) as RosterLockV1Draft).stagedLock;
  }
  function writeJson(name: string, value: unknown){
    const path = pathJoin(tempDir, name);
    writeFileSync(path, JSON.stringify(value));
    return path;
  }
  async function installSchema(){
    await run(setGameConfigSchemaCommand, ["--draft", draftPath, "--json", writeJson("schema.json", SCHEMA)]);
  }

  describe("engine set-game-config-schema", () => {
    it("sets engine.gameConfigSchema and fills gameConfig from its defaults", async () => {
      await installSchema();
      expect(readLock().engine.gameConfigSchema).toEqual(SCHEMA);
      expect(readLock().gameConfig).toEqual({ rounds: 3, mode: "single" });
    });

    it("keeps current settings that fit a replacement schema", async () => {
      await installSchema();
      await run(gameConfigSetCommand, ["--draft", draftPath, "--set", "rounds=7"]);
      await installSchema();
      expect(readLock().gameConfig).toEqual({ rounds: 7, mode: "single" });
    });

    it("refuses a schema the current settings don't fit", async () => {
      await installSchema();
      const stricter = { ...SCHEMA, properties: { ...SCHEMA.properties, mode: { type: "string", enum: ["tag"] } } };
      const { exitCode, errors } = await run(setGameConfigSchemaCommand, ["--draft", draftPath, "--json", writeJson("s.json", stricter)]);
      expect(exitCode).toBe(1);
      expect(errors.join("\n")).toMatch(/--clear/);
      expect(readLock().engine.gameConfigSchema).toEqual(SCHEMA);
    });

    it("--clear removes the schema and gameConfig together", async () => {
      await installSchema();
      await run(setGameConfigSchemaCommand, ["--draft", draftPath, "--clear"]);
      expect(readLock().engine.gameConfigSchema).toBeUndefined();
      expect(readLock().gameConfig).toBeUndefined();
    });

    it("rejects something that isn't a schema", async () => {
      const { exitCode } = await run(setGameConfigSchemaCommand, ["--draft", draftPath, "--json", writeJson("a.json", [1])]);
      expect(exitCode).toBe(1);
      expect(readLock().engine.gameConfigSchema).toBeUndefined();
      const invalid = { type: "object", properties: { rounds: { type: "integr" } } };
      expect((await run(setGameConfigSchemaCommand, ["--draft", draftPath, "--json", writeJson("b.json", invalid)])).exitCode).toBe(1);
      expect((await run(setGameConfigSchemaCommand, ["--draft", draftPath, "--json", writeJson("c.json", { type: "string" })])).exitCode).toBe(1);
      expect(readLock().engine.gameConfigSchema).toBeUndefined();
    });
  });

  describe("game-config set", () => {
    it("fills in the schema's defaults for anything not set", async () => {
      await installSchema();
      await run(gameConfigSetCommand, ["--draft", draftPath, "--set", "mode=tag"]);
      expect(readLock().gameConfig).toEqual({ rounds: 3, mode: "tag" });
    });

    it("keeps earlier settings when --set changes another one", async () => {
      await installSchema();
      await run(gameConfigSetCommand, ["--draft", draftPath, "--json", writeJson("a.json", { rounds: 1, mode: "tag" })]);
      await run(gameConfigSetCommand, ["--draft", draftPath, "--set", "rounds=5"]);
      expect(readLock().gameConfig).toEqual({ rounds: 5, mode: "tag" });
    });

    it("refuses values the schema doesn't allow", async () => {
      await installSchema();
      const { exitCode, errors } = await run(gameConfigSetCommand, ["--draft", draftPath, "--set", "rounds=0"]);
      expect(exitCode).toBe(1);
      expect(errors.join("\n")).toMatch(/gameConfig\.rounds/);
      expect(readLock().gameConfig).toEqual({ rounds: 3, mode: "single" });
      expect((await run(gameConfigSetCommand, ["--draft", draftPath, "--set", "lifeBar=3"])).exitCode).toBe(1);
    });

    it("needs engine.gameConfigSchema first", async () => {
      const { exitCode, errors } = await run(gameConfigSetCommand, ["--draft", draftPath, "--set", "rounds=1"]);
      expect(exitCode).toBe(1);
      expect(errors.join("\n")).toMatch(/set-game-config-schema/);
    });

  });
});
