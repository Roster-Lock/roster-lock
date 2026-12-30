import { describe, it, expect } from "vitest";
import { cloneJSON } from "@roster-lock/utils";
import { RosterLockV1Config } from "@roster-lock/types";

import { ROSTERLOCK_V1_CASTER_JSONSCHEMA } from "../src/match-lock-file/match-config/version-1/lock/index.js";
import { EMPTY_ROSTER_LOCK } from "../src/match-lock-file/match-config/version-1/usage/empty-configs.js";

const SCHEMA = {
  type: "object",
  properties: {
    rounds: { type: "integer", minimum: 1, default: 3 },
    mode: { type: "string", enum: ["single", "tag"], default: "single" },
  },
  required: ["rounds", "mode"],
  additionalProperties: false,
};

function lockWith(gameConfigSchema: unknown, gameConfig: unknown): RosterLockV1Config {
  const lock = cloneJSON(EMPTY_ROSTER_LOCK);
  if(gameConfigSchema !== undefined) lock.engine.gameConfigSchema = gameConfigSchema as never;
  if(gameConfig !== undefined) lock.gameConfig = gameConfig as never;
  return lock;
}

function errorsFor(gameConfigSchema: unknown, gameConfig: unknown): string {
  const result = ROSTERLOCK_V1_CASTER_JSONSCHEMA.safeCast(lockWith(gameConfigSchema, gameConfig));
  return result.valid ? "" : result.error.map((e) => e.message ?? "").join("\n");
}

describe("lock gameConfig", () => {
  it("is fine with neither a schema nor a gameConfig", () => {
    expect(errorsFor(undefined, undefined)).toBe("");
  });

  it("accepts a gameConfig matching engine.gameConfigSchema", () => {
    expect(errorsFor(SCHEMA, { rounds: 1, mode: "tag" })).toBe("");
  });

  it("refuses a gameConfig without engine.gameConfigSchema", () => {
    expect(errorsFor(undefined, { rounds: 1 })).toMatch(/engine\.gameConfigSchema isn't/);
  });

  it("refuses engine.gameConfigSchema without a gameConfig", () => {
    expect(errorsFor(SCHEMA, undefined)).toMatch(/needs a gameConfig/);
  });

  it("refuses a gameConfig that doesn't match the schema", () => {
    expect(errorsFor(SCHEMA, { rounds: 0, mode: "tag" })).toMatch(/gameConfig\.rounds/);
    expect(errorsFor(SCHEMA, { rounds: 1, mode: "simul" })).toMatch(/gameConfig\.mode/);
    expect(errorsFor(SCHEMA, { rounds: 1 })).toMatch(/requires property "mode"/);
    expect(errorsFor(SCHEMA, { rounds: 1, mode: "tag", lifeBar: 3 })).toMatch(/lifeBar/);
  });

  it("doesn't fill in the schema's defaults", () => {
    const lock = lockWith(SCHEMA, { rounds: 1, mode: "tag" });
    ROSTERLOCK_V1_CASTER_JSONSCHEMA.cast(lock);
    expect(lock.gameConfig).toEqual({ rounds: 1, mode: "tag" });
  });
});
