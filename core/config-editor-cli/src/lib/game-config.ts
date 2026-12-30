import Ajv, { SchemaObject } from "ajv";
import { GameConfigJSONObject } from "@roster-lock/types";

// Checks `values` against a lock's engine.gameConfigSchema and fills in anything the schema has a
// `default` for that `values` doesn't set - so a lock written by this CLI always spells out every
// setting. Returns the filled-in copy; throws naming every problem. ajv is fine here (this CLI
// runs in Node); the lock's own caster does the Worker-safe check of the same thing.
// A schema that doesn't compile throws a plain Error; values that don't fit throw this.
export class GameConfigMismatchError extends Error {}

export function fillGameConfig(schema: SchemaObject, values: GameConfigJSONObject): GameConfigJSONObject {
  const filled = structuredClone(values);
  let validate;
  try {
    validate = new Ajv({ useDefaults: true, allErrors: true, strict: false }).compile(schema);
  } catch(e){
    throw new Error(`engine.gameConfigSchema isn't a valid JSON Schema: ${(e as Error).message}`);
  }
  if(!validate(filled)){
    const problems = (validate.errors ?? []).map((error) => {
      const where = error.instancePath.replace(/^\//, "").replace(/\//g, ".");
      return `gameConfig${where ? `.${where}` : ""} ${error.message}`;
    });
    throw new GameConfigMismatchError(`The game config doesn't fit engine.gameConfigSchema: ${problems.join("; ")}`);
  }
  return filled;
}
