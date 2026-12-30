import { JSONSchemaType } from "ajv";
import { RosterLockV1Config, SuggestedSelection, UntrustedScriptRef } from "@roster-lock/types";
import { defineKeyword, nullable } from "../../../../../util-types/json-schema";
import { countSchema } from "../../../shared/count";
import { untrustedScriptDictionarySchema } from "../../selection/caster-json-schema/script";
import { validateSuggestedSelections } from "../validate/suggested-selections";

type SuggestedSelections = NonNullable<RosterLockV1Config["engine"]["suggestedSelections"]>;

// Everything that ties a suggestion to the engine (piece type exists and is
// selected, refs resolve against the suggestion's own scriptDictionary, ...)
// is checked here in one go. The sub-schemas below deliberately don't reuse
// the selection section's keywords: those resolve script refs and ban lists
// against the lock's own selection and rosters, which a suggestion isn't
// about.
export const suggestedSelectionsSchemaValidator = defineKeyword({
  keyword: "engineSuggestedSelections",
  type: "object",
  validate: function (suggestions: SuggestedSelections, { engine }: RosterLockV1Config){
    validateSuggestedSelections(suggestions, engine);
  }
});

const scriptRefSchema: JSONSchemaType<UntrustedScriptRef> = {
  type: "object",
  required: ["src"],
  additionalProperties: false,
  properties: {
    src: { type: "string" },
    method: nullable({ type: "string" }),
  },
};

const suggestedSelectionSchema: JSONSchemaType<SuggestedSelection> = {
  type: "object",
  required: ["config", "scriptDictionary"],
  additionalProperties: false,
  properties: {
    description: nullable({ type: "string" }),
    config: {
      type: "object",
      required: ["type", "validation"],
      additionalProperties: false,
      properties: {
        type: { type: "string", const: "normal" },
        validation: {
          type: "object",
          required: ["count", "unique", "customValidation"],
          additionalProperties: false,
          properties: {
            count: countSchema,
            unique: { type: "boolean" },
            banList: { type: "array", items: { type: "string" } },
            customValidation: { type: "array", items: scriptRefSchema },
          },
        },
        mergeAlgorithm: nullable(scriptRefSchema),
      },
    },
    scriptDictionary: untrustedScriptDictionarySchema,
  },
};

export const suggestedSelectionsSchema: JSONSchemaType<SuggestedSelections> = {
  type: "object",
  required: [],
  [suggestedSelectionsSchemaValidator.keyword]: true,
  additionalProperties: {
    type: "object",
    required: [],
    propertyNames: { type: "string", minLength: 1 },
    additionalProperties: suggestedSelectionSchema,
  },
};

export const suggestedSelectionsKeywords = [
  suggestedSelectionsSchemaValidator,
];
