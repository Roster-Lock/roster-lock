import { Schema, Validator } from "jsonschema";
import { RosterLockV1Config } from "@roster-lock/types";
import { defineKeyword, nullable } from "../../../util-types/json-schema";

// Checked with jsonschema (an interpreter), not ajv - like the rest of this caster it has to run
// inside Workers, where ajv's codegen isn't allowed. engine.gameConfigSchema itself is already
// known to be a valid draft-07 object schema by the time this runs (see engine's isJSONSchema).
const gameConfigValidator = new Validator();

// The lock's gameConfig only exists alongside engine.gameConfigSchema, and has to satisfy it. A
// lock with a schema has to have a gameConfig too - the roster author's settings are what every
// match runs with, so they're spelled out rather than left to whichever plugin reads the lock.
// Sits on the lock's root (not on the gameConfig property) because the "no gameConfig" half of
// it has to run when gameConfig is absent, which a property keyword never sees.
export const gameConfigMatchesSchemaKeyword = defineKeyword({
  keyword: "gameConfigMatchesSchema",
  type: "object",
  validate: function (lock: RosterLockV1Config){
    const schema = lock.engine?.gameConfigSchema;
    const gameConfig = lock.gameConfig;
    if(schema === undefined){
      if(gameConfig !== undefined){
        throw new Error("gameConfig is set, but engine.gameConfigSchema isn't - there's nothing to describe it");
      }
      return;
    }
    if(gameConfig === undefined){
      throw new Error("engine.gameConfigSchema is set, so the lock needs a gameConfig that matches it");
    }
    const result = gameConfigValidator.validate(gameConfig, schema as Schema, { nestedErrors: true });
    if(!result.valid){
      const problems = result.errors.map((e) => e.stack.replace(/^instance/, "gameConfig"));
      throw new Error(`gameConfig doesn't match engine.gameConfigSchema: ${problems.join("; ")}`);
    }
  },
});

export const gameConfigValuesSchema = nullable({ type: "object", required: [], additionalProperties: true });

export const gameConfigKeywords = [gameConfigMatchesSchemaKeyword];
