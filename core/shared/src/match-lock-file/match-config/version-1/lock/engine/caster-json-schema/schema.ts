import { JSONSchemaType } from "ajv";
import { RosterLockV1Config } from "@roster-lock/types";
type RosterLockEngineConfig = RosterLockV1Config["engine"];


import { assetsSchema, assetKeywords } from "./asset";
import { requirementsSchema, requirementKeywords } from "./requirements";
import { pathVariablesSchema, pathVariableKeywords } from "./variables";
import { suggestedSelectionsSchema, suggestedSelectionsKeywords } from "./suggestedSelections";
import { gameConfigSchemaSchema, gameConfigSchemaKeywords } from "./gameConfigSchema";
import { nullable, defineKeyword } from "../../../../../util-types/json-schema";
import { countSchema } from "../../../shared/count";
import { validatePieceCount } from "../validate/piece/piece-count";

const pieceCountSchemaValidator = defineKeyword({
  keyword: "enginePieceCountOnlyMandatory",
  type: "object",
  validate: validatePieceCount,
});

const pieceDefinitionSchema: JSONSchemaType<
  RosterLockEngineConfig["pieceDefinitions"][string]
> = {
  type: "object",
  [pieceCountSchemaValidator.keyword]: true,
  required: ["selectionStrategy", "requires", "pathVariables", "assets"],
  additionalProperties: false,
  properties: {
    selectionStrategy: { type: "string", enum: ["mandatory", "personal", "shared", "on demand"] },
    pathVariables: pathVariablesSchema,
    requires: requirementsSchema,
    assets: assetsSchema,
    // Only allowed on "mandatory" piece types - see validate/piece/piece-count.ts.
    count: nullable(countSchema),
  },
}

export const engineSchema: JSONSchemaType<RosterLockEngineConfig> = {
  type: "object",
  required: ["name", "version", "pieceDefinitions"],
  additionalProperties: false,
  properties: {
    name: { type: "string" },
    version: { type: "string" },
    pieceDefinitions: {
      type: "object",
      required: [],
      additionalProperties: pieceDefinitionSchema
    },
    // Ready-made selection configs per piece type - see ./suggestedSelections.ts.
    suggestedSelections: nullable(suggestedSelectionsSchema),
    // A valid JSON Schema for an object (see ./gameConfigSchema.ts). The
    // lock's gameConfig is checked against it at the lock's root (see
    // ../../game-config.ts); the game launcher plugin still checks gameConfig
    // against its own copy too.
    gameConfigSchema: nullable(gameConfigSchemaSchema),
  }
}

export const engineKeywords = [
  ...pathVariableKeywords,
  ...requirementKeywords,
  ...assetKeywords,
  ...suggestedSelectionsKeywords,
  ...gameConfigSchemaKeywords,
  pieceCountSchemaValidator,
]

