import type { SchemaObject } from "ajv";
import {
  PieceType, Count, Sha256
} from "../shared";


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
  Selection configs the engine's own UI/matchmaker knows how to drive (e.g. "3v3
  tag team" or "1v1"), identified by hash. `tag` lets the game match a hash to one
  of its hardcoded selection screens without hardcoding the hash itself - a config
  revision gets a new hash under the same tag, and old rooms keep resolving via
  their original entry. Informational only - custom selection configs outside this
  list are still valid, they just won't be offered by that UI.
  */
  officialSelections?: Array<{ tag: string, hash: Sha256 }>,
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
