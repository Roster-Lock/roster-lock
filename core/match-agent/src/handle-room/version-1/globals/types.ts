import type { PluginPinOptions } from "../plugin-pin";

import { ISimpleEventEmitter, createSimpleEmitter } from "@roster-lock/utils";
import { IFolderDB } from "./FolderDB";
import { PluginManager } from "@roster-lock/plugin-runtime";
import { GameEndedResult, GameProcessHandle, HandleFullSelectionArg } from "@roster-lock/types";

// pluginName is kept alongside the handle (not just the handleId key) so a
// process can be listed/identified without a caller having to already know
// which plugin started it - see game-launcher/process.ts's listGameProcesses.
//
// relayRoomId/result let a client tie a finished game back to the match it
// started (e.g. a matchmaker reporting the winner) - result is only set once
// the plugin's gameEnded fires, which it may never do (crash, early quit).
export type ProcessHandleEntry = {
  pluginName: string,
  handle: GameProcessHandle,
  relayRoomId: string,
  result?: GameEndedResult,
}

// Payload of processEvents' "trustedResult" (and gameProcessesWs's event of
// the same name) - a result the plugin read from the game itself.
export type TrustedResult = {
  handleId: string,
  pluginName: string,
  relayRoomId: string,
  result: GameEndedResult,
}

// What bindStepsToBridge already computes once a room's selection protocol
// finishes (steps.ts) - saved here, keyed by relayRoomId, so the later,
// separate game-launch request (game-launcher/start.ts's startGameLauncher, which
// has no other way to recover this) can hand it to piece-selection-sort's
// handleGameComplete once a plugin reports a winner. In-memory only, same
// best-effort tradeoff as processHandles - an entry for a room whose game
// never reports a result just outlives its usefulness until a restart.
export type GameCompletionContext = Omit<HandleFullSelectionArg, "dataDir">;

export type V1Env = {
  fileDB: IFolderDB,
  // Where pinned plugin manifests come from and how plugins get installed -
  // the official repo and npm unless a test overrides them (see plugin-pin.ts).
  pluginPin: PluginPinOptions,
  pluginRuntime: PluginManager,
  // The same config file findConfigFile() resolved at startup (see
  // ../../../config/findFile.ts) - carried here so routes can read/write
  // sibling files that should travel with it (e.g. input-bindings.ts),
  // without each one re-deriving where match-agent's portable root is.
  configFilePath: string,
  // In-memory only - a match-agent restart loses track of processes it
  // started before the restart (same best-effort tradeoff as GameProcessHandle
  // itself; there's no persistent process-supervision story here).
  processHandles: Map<string, ProcessHandleEntry>,
  gameCompletionContext: Map<string, GameCompletionContext>,
  // What game-launcher/process.ts's gameProcessesWs listens on, so a client
  // can watch process status live instead of polling /game-launcher/processes.
  processEvents: ProcessEvents,
}

// One typed emitter per event, rather than a string-keyed EventEmitter, so
// each event's payload is checked at both ends.
export type ProcessEvents = {
  // processHandles gained an entry, or one of its handles exited, crashed
  // or reported a result.
  changed: ISimpleEventEmitter<[]>,
  // A plugin's gameEnded reported a result.
  trustedResult: ISimpleEventEmitter<[TrustedResult]>,
};

export function createProcessEvents(): ProcessEvents {
  return {
    changed: createSimpleEmitter<[]>(),
    trustedResult: createSimpleEmitter<[TrustedResult]>(),
  };
}
