import type { SchemaObject } from "ajv";
import {
  PieceType, Count
} from "../shared";
import type { SelectionNormalConfig, ScriptDictionary } from "./selection";

export type SuggestedSelectionTitle = string;
export type SuggestedSelection = {
  description?: string,
  config: SelectionNormalConfig,
  // Every script config refers to (and everything those import).
  scriptDictionary: ScriptDictionary,
};


export type RosterLockEngineConfig = {
  name: string,
  version: string,
  pieceDefinitions: Record<PieceType, {
    selectionStrategy: EngineSelectionStrategy,
    requires: Array<PieceType>
    pathVariables: Array<string>,
    assets: Array<EngineAssetDefinition>
    /*
    Only for "mandatory" piece types: how many pieces the roster may list -
    exactly n, any number ("*"), or a [min, max] range (max may be "*"), the
    same Count an asset uses for its files. Nobody picks a mandatory piece -
    every player downloads all of them - so this is how an engine that can only
    use so many at once (e.g. Ikemen's one motif per match, [0, 1]) says so.
    Absent means any number.
    */
    count?: Count,
  }>,
  /*
  Ready-made "normal" selection configs per piece type (e.g. "1v1" or "3v3 tag"
  for characters, "Vote" for stages), keyed by title - usually copied from the
  game launcher plugin, the same way pieceDefinitions and gameConfigSchema are,
  so a roster author can start from a config the engine is known to support
  instead of guessing its shape.

  Applying one copies its config into selection.piece[pieceType] and merges its
  scriptDictionary into selection.scriptDictionary (same path + same content is
  fine, same path + different content is a conflict). After that it's an
  ordinary copy - editing it doesn't touch the suggestion, and nothing records
  which suggestion it came from; an editor can still tell whether it's an exact
  match by comparing.

  Informational only, like gameConfigSchema: a game launcher validates the
  lock's selection config by its own rules, never by whether it matches one of
  these (they're only as trustworthy as whoever wrote the lock). They are part
  of the engine section, though, which a matchmaker may require to be exactly
  the game launcher's own engine config.

  Script refs in a suggestion's config point into the suggestion's own
  scriptDictionary, not the lock's.
  */
  suggestedSelections?: Record<PieceType, Record<SuggestedSelectionTitle, SuggestedSelection>>,
  /*
  A JSON Schema (draft-07, for an object) for the game's own match settings (round count, round time,
  ...) - usually copied from the game launcher plugin the same way
  pieceDefinitions are, so an editor can render the lock's `gameConfig` form
  (and prefill it from the schema's `default`s) without the plugin installed.
  The values themselves are the lock's top-level `gameConfig`, which the lock
  validator checks against this schema. The plugin still checks them against
  its own copy too before running anything, since this copy is only as
  trustworthy as whoever wrote the lock.
  */
  gameConfigSchema?: SchemaObject,
};

// A lock's `gameConfig` values. Plain JSON - the lock is hashed and shipped as
// JSON, so nothing else fits.
// Spelled out here rather than imported from @roster-lock/utils (which
// depends on this package, not the other way around).
type GameConfigJSONValue = string | number | boolean | null | Array<GameConfigJSONValue> | GameConfigJSONObject;
export type GameConfigJSONObject = { [key: string]: GameConfigJSONValue | undefined };

export type AssetClassification = "logic" | "media" | "doc";
export type EngineAssetDefinition = {
  name: string,
  classification: AssetClassification,
  count: Count
  glob: Array<string>,
};

export type EngineSelectionStrategy = (
  | "mandatory"
  | "personal"
  | "shared"
  | "on demand"
);
