import { describe, it, expect } from "vitest";
import { cloneJSON } from "@roster-lock/utils";
import { RosterLockV1Config } from "@roster-lock/types";

import { ROSTERLOCK_V1_CASTER_JSONSCHEMA } from "../../src/match-lock-file/match-config/version-1/lock/index.js";
import { EMPTY_ROSTER_LOCK } from "../../src/match-lock-file/match-config/version-1/usage/empty-configs.js";

// With an empty gameConfig - a lock with a schema has to have one (see tests/game-config.spec.ts).
function lockWithSchema(gameConfigSchema: unknown): RosterLockV1Config {
  const lock = cloneJSON(EMPTY_ROSTER_LOCK);
  lock.engine.gameConfigSchema = gameConfigSchema as never;
  lock.gameConfig = {};
  return lock;
}

function errorsFor(gameConfigSchema: unknown): Array<string> {
  const result = ROSTERLOCK_V1_CASTER_JSONSCHEMA.safeCast(lockWithSchema(gameConfigSchema));
  return result.valid ? [] : result.error.map((e) => e.message ?? "");
}

describe("engine gameConfigSchema validation", () => {
  it("is optional", () => {
    expect(() => ROSTERLOCK_V1_CASTER_JSONSCHEMA.cast(cloneJSON(EMPTY_ROSTER_LOCK))).not.toThrow();
  });

  it("accepts a valid object schema", () => {
    expect(errorsFor({
      type: "object",
      properties: {
        rounds: { type: "integer", minimum: 1, default: 3 },
        mode: { type: "string", enum: ["single", "tag"], default: "single" },
      },
      additionalProperties: false,
    })).toEqual([]);
  });

  it("rejects a schema that isn't valid JSON Schema", () => {
    expect(errorsFor({ type: "object", properties: { rounds: { type: "integr" } } }).join("\n"))
      .toMatch(/Not a valid JSON Schema/);
    expect(errorsFor({ type: "object", required: "rounds" }).join("\n")).toMatch(/Not a valid JSON Schema/);
    expect(errorsFor({ type: "object", properties: { rounds: { minimum: "one" } } }).join("\n"))
      .toMatch(/Not a valid JSON Schema/);
  });

  it("rejects a boolean schema, or one whose root isn't an object", () => {
    expect(errorsFor(true)).not.toEqual([]);
    expect(errorsFor(false)).not.toEqual([]);
    expect(errorsFor({ type: "string" })).not.toEqual([]);
    expect(errorsFor({ properties: {} })).not.toEqual([]);
  });
});
