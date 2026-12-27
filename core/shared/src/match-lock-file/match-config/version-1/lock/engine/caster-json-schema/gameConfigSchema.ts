import { Schema, Validator } from "jsonschema";
// The JSON Schema draft-07 meta-schema - the draft ajv (and so the game launcher plugins' own
// JSONSchemaType schemas) default to. Taken from ajv rather than copied in, so it's the exact
// document ajv itself validates schemas against.
import draft07MetaSchema from "ajv/dist/refs/json-schema-draft-07.json";
import { defineKeyword } from "../../../../../util-types/json-schema";

// Checked with jsonschema (an interpreter), not ajv - like the rest of this caster it has to run
// inside Workers, where ajv's codegen isn't allowed.
const metaSchemaValidator = new Validator();
// jsonschema's Schema type doesn't allow boolean sub-schemas (the meta-schema uses `default: true`),
// though the validator itself handles them.
const metaSchema = draft07MetaSchema as unknown as Schema;

// The value has to be a valid JSON Schema (draft-07). Only says the schema is well formed - whether
// the lock's gameConfig satisfies it is checked at the lock's root (see ../../game-config.ts).
export const jsonSchemaKeyword = defineKeyword({
  keyword: "isJSONSchema",
  type: "object",
  validate: function (schema: unknown){
    const result = metaSchemaValidator.validate(schema, metaSchema, { nestedErrors: true });
    if(!result.valid){
      throw new Error(`Not a valid JSON Schema: ${result.errors.map((e) => e.stack).join("; ")}`);
    }
  },
});

// engine.gameConfigSchema: a JSON Schema for the lock's gameConfig, which is always an object of
// settings - so the schema's root has to say `type: "object"` (a bare true/false schema, or one
// describing a string, could never describe that).
export const gameConfigSchemaSchema = {
  type: "object",
  required: ["type"],
  properties: { type: { const: "object" } },
  additionalProperties: true,
  [jsonSchemaKeyword.keyword]: true,
};

export const gameConfigSchemaKeywords = [jsonSchemaKeyword];
