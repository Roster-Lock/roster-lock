import { RosterLockIdentity } from "../shared";
import { RosterLockEngineConfig, GameConfigJSONObject } from "./engine";
import { RosterLockPiece } from "./roster";
import { RosterLockSelectionConfig } from "./selection";
import { RosterLockPieceMeta } from "./piece-meta";

export * from "./engine";
export * from "./roster";
export * from "./selection";
export * from "./piece-meta";


export type RosterLockV1Config = {
  configIdentity: RosterLockIdentity<"lock", 1>,

  author: string,
  title: string,
  version: string,
  engine: RosterLockEngineConfig,
  rosters: Record<string, Array<RosterLockPiece>>,
  selection: RosterLockSelectionConfig,
  pieceMeta: RosterLockPieceMeta,
  /*
  The game's match settings for every match played with this roster, set by
  the roster author. Authoritative: a room doesn't get to change them.
  Present exactly when engine.gameConfigSchema is, and has to match it (the
  lock validator checks both). A lock with neither leaves its match settings to
  the game launcher plugin.
  */
  gameConfig?: GameConfigJSONObject,
}

