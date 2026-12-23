
import { MessageBridge, createKeyedThrottle } from "@roster-lock/utils";
import {
  FinalSelection, RosterLockV1Config, SelectedPiece, UserSelection, PlayerId,
  RosterLockV1SyncDLResult
} from "@roster-lock/types";
import { runSelection } from "@roster-lock/shared";
import { encryptJSON, decryptJSON } from "../handleRoomSelections/encryption";
import { createRandomSeed } from "../handleRoomSelections/random";
import { z, ZodType } from "zod";
import { UserSelectionSchema } from "../schema/selected";
import { PluginManager, PluginMismatch } from "@roster-lock/plugin-runtime";
import { handleDownloads } from "../handleDownloads";
import { IFolderDB } from "../globals/FolderDB";
import { GameCompletionContext } from "../globals/types";
import {
  ROSTERLOCK_DOWNLOAD_STATE, RosterLockDownloadUpdate, RosterLockPeerDownloadUpdate, RoomMachine,
  rosterLockDownloadPieceKey,
} from "@roster-lock/types";
import { PeerDownloadUpdateSchema } from "../schema/download-update";

// How often this machine forwards one piece's downloadProgress ticks to the
// relay, which re-broadcasts each to every machine in the room. The relays
// enforce a slightly lower floor (see their download-progress handlers).
export const DOWNLOAD_PROGRESS_THROTTLE_MS = 250;

type MachinePublicKey = string;

type EncryptedValue = Awaited<ReturnType<typeof encryptJSON>>;

type RoomState = (
  | { state: "plugin-check" }
  | { state: "user-selection" }
  | { state: "all-selection-for-user-decryption" }
  | { state: "all-decryption-for-user-final", encrypted: Record<MachinePublicKey, EncryptedValue["encryptedValue"]> }
  | { state: "user-download", finalSelection: FinalSelection }
  | { state: "all-download", finalSelection: FinalSelection, downloadResults: Awaited<ReturnType<typeof handleDownloads>> }
  | { state: "ended" }
)

type RoomArgs = {
  bridge: MessageBridge,
  fileDB: IFolderDB,
  pluginRuntime: PluginManager,
  machines: Array<{ publicKey: MachinePublicKey, playerCount: number }>,
  ownMachinePublicKey: MachinePublicKey,
  // This machine's local players' selections, keyed by local player index
  // (0-based). A machine with multiple controllers plugged in submits one
  // entry per local player over its single relay connection.
  ownSelections: Record<number, UserSelection>,
  lockConfig: RosterLockV1Config,
  gameControlledSelections: Record<string, Array<SelectedPiece> | Record<PlayerId, Array<SelectedPiece>>>,
  // Lets a caller stash this room's {lockConfig, localUsers, userSelections}
  // for later reuse once a game started from this room reports a result -
  // see game-launcher/start.ts's gameEnded handler, which has no other way to
  // recover this (it's a separate request cycle from this one entirely).
  onGameComplete?: (ctx: GameCompletionContext) => void,
  // Answers the room's first step (docs/v2/room-protocol-v1.md section 5.0):
  // throws when this machine's plugins don't match the room's pinned
  // commit, which fails the room with that message. Absent = always "ok".
  checkPlugins?: (pluginManifestCommit: string | null) => Promise<void>,
}

export type ProgressListeners = Partial<{
  onState: (state: string)=>void,
  // Every machine's updates (this one's included, echoed back by the relay),
  // tagged with whose they are.
  onDownloadProgress: (update: RosterLockPeerDownloadUpdate)=>void,
  // The room's machines, as the relay lists them - sent once, before any
  // download progress, so updates can be matched to a display name.
  onMachines: (machines: Array<RoomMachine>)=>void,
  // This machine's plugins don't match the room's pin - sent just before the
  // room fails, so the client can tell the player to update.
  onPluginsOutOfDate: (mismatches: Array<PluginMismatch>)=>void,
}>

type UserInput = {
  userSelection: UserSelection,
  randomSeed: string,
}

// What one machine actually sends over the wire: all of its local players'
// selections plus the one random seed it contributes to the room.
type MachinePayload = {
  selections: Record<number, UserSelection>,
  randomSeed: string,
}

export function bindStepsToBridge(
  {
    bridge,
    fileDB,
    pluginRuntime,
    machines,
    ownMachinePublicKey,
    ownSelections,
    lockConfig,
    gameControlledSelections,
    onGameComplete,
    checkPlugins,
  }: RoomArgs,
  progressListeners: ProgressListeners = {}
): Promise<RosterLockV1SyncDLResult>{
  const { resolve, reject, promise } = Promise.withResolvers<RosterLockV1SyncDLResult>();
  const downloadAbort = new AbortController();
  const heartbeat = trackHeartbeat(30_000);
  const stateTracker = new StateTracker({ state: "plugin-check" }, progressListeners);

  const rngSeed = createRandomSeed();
  const ownEncrypted = encryptJSON({ selections: ownSelections, randomSeed: rngSeed });
  // Filled in by "all-decryption-for-user-final" below, read back by the
  // handleFullSelection hook once the whole room promise settles.
  let decryptedSelections: Record<PlayerId, UserInput> = {};

  bridge.onRequest("ping", ()=>{
    heartbeat.heartBeat();
    return "pong";
  });

  // Confirm this machine runs the room's pinned plugin versions
  let pluginCheckStarted = false;
  bridge.onRequest("plugin-check", async (data)=>{
    heartbeat.heartBeat();
    if(stateTracker.get().state !== "plugin-check" || pluginCheckStarted) throw new Error("Invalid State");
    const casted = PluginCheckSchema.safeParse(data);
    if(!casted.success) throw new Error("Invalid Plugin Check");
    pluginCheckStarted = true;
    await checkPlugins?.(casted.data.pluginManifestCommit);
    stateTracker.set({ state: "user-selection" });
    return "ok";
  });

  // Return Encrypted Selections
  // A relay may skip plugin-check (SKIP_PLUGIN_CHECK, a dev setting) and
  // start here - no weaker than a relay sending a null pin. Not while a
  // plugin-check it did send is still running, though.
  bridge.onRequest("user-selection", async ()=>{
    heartbeat.heartBeat();
    const state = stateTracker.get();
    const skippedPluginCheck = state.state === "plugin-check" && !pluginCheckStarted;
    if(state.state !== "user-selection" && !skippedPluginCheck) throw new Error("Invalid State");
    const { encryptedValue } = await ownEncrypted;
    stateTracker.set({ state: "all-selection-for-user-decryption" });
    return encryptedValue;
  });
  // Handle All Selections
  // Return Decryption Key
  bridge.onRequest("all-selection-for-user-decryption", async (data)=>{
    heartbeat.heartBeat();
    const state = stateTracker.get();
    if(state.state !== "all-selection-for-user-decryption") throw new Error("Invalid State");
    const casted = EncryptedSelectionSchema.safeParse(data);
    if(!casted.success) throw new Error("Invalid Selections");
    if(Object.keys(casted.data).length !== machines.length) throw new Error("Invalid Machine Count");
    for(const machine of machines){
      if(!casted.data[machine.publicKey]) throw new Error("Missing Machine Selections");
    }
    const { key } = await ownEncrypted;
    stateTracker.set({ state: "all-decryption-for-user-final", encrypted: casted.data });
    return key;
  })
  // Handle All Decryption Keys
  // Return Final Selections
  bridge.onRequest("all-decryption-for-user-final", async (data)=>{
    heartbeat.heartBeat();
    const state = stateTracker.get();
    if(state.state !== "all-decryption-for-user-final") throw new Error("Invalid State");
    const allEncrypted = state.encrypted;
    const casted = DecryptionKeySchema.safeParse(data);
    if(!casted.success) throw new Error("Invalid Decryption Keys");
    if(Object.keys(casted.data).length !== machines.length) throw new Error("Invalid Machine Count");
    const keys = casted.data;
    await Promise.all(machines.map(async (machine)=>{
      const encrypted = allEncrypted[machine.publicKey];
      if(!encrypted) throw new Error("Missing Encrypted Selections");
      const key = keys[machine.publicKey];
      if(!key) throw new Error("Missing Decryption Key");
      const decrypted = await decryptJSON(key, encrypted);
      const casted = MachinePayloadSchema.safeParse(decrypted);
      if(!casted.success) throw new Error("Invalid Selections");
      const { selections, randomSeed } = casted.data;
      // A machine can't submit more or fewer player selections than it
      // declared to the matchmaker when the room was created.
      if(Object.keys(selections).length !== machine.playerCount){
        throw new Error("Player Count Mismatch");
      }
      // Keys must be exactly "0".."playerCount-1", so every PlayerId in the
      // room can be worked out from the machine list alone - a game building
      // a "game-controlled" personal selection has to key it by PlayerId
      // before the room starts.
      assertLocalPlayerIndexes(Object.keys(selections));
      for(const [index, userSelection] of Object.entries(selections)){
        decryptedSelections[`${machine.publicKey}:${index}`] = { userSelection, randomSeed };
      }
    }))
    const finalSelection = await runSelection(
      lockConfig, gameControlledSelections, decryptedSelections, (script)=>(pluginRuntime.runUntrustedScript(script))
    );
    stateTracker.set({ state: "user-download", finalSelection: finalSelection });

    return finalSelection;
  })

  // downloadProgress ticks are throttled per piece; every other update is a
  // state change and goes out at once - after flushing that piece's pending
  // tick (or every piece's, for the room-wide ones) so it can't be overtaken.
  const progressThrottle = createKeyedThrottle<RosterLockDownloadUpdate>(
    DOWNLOAD_PROGRESS_THROTTLE_MS,
    (event)=>bridge.sendEvent("download-progress", event),
    (a, b)=>(
      a.type === ROSTERLOCK_DOWNLOAD_STATE.downloadProgress && b.type === ROSTERLOCK_DOWNLOAD_STATE.downloadProgress
      && a.progress === b.progress
    ),
  );
  const sendDownloadUpdate = (event: RosterLockDownloadUpdate)=>{
    const pieceKey = rosterLockDownloadPieceKey(event);
    if(event.type === ROSTERLOCK_DOWNLOAD_STATE.downloadProgress && pieceKey){
      progressThrottle.push(pieceKey, event);
      return;
    }
    if(pieceKey) progressThrottle.flush(pieceKey);
    else progressThrottle.flushAll();
    bridge.sendEvent("download-progress", event);
  };

  bridge.onRequest("user-download", async ()=>{
    heartbeat.heartBeat();
    const state = stateTracker.get();
    if(state.state !== "user-download") throw new Error("Invalid State");
    const downloadResults = await handleDownloads(
      fileDB, lockConfig, state.finalSelection, {
        onProgress: sendDownloadUpdate,
        abortSignal: downloadAbort.signal,
      }
    );
    stateTracker.set({ state: "all-download", finalSelection: state.finalSelection, downloadResults });
    return "ok"
  })

  // Relayed from every machine in the room - validated, and dropped (not
  // thrown: one bad progress event shouldn't fail the room) if it's malformed
  // or claims to be from a machine that isn't in it.
  const roomPublicKeys = new Set(machines.map((machine)=>machine.publicKey));
  bridge.onEvent("download-progress", (data: unknown)=>{
    heartbeat.heartBeat();
    const parsed = PeerDownloadUpdateSchema.safeParse(data);
    if(!parsed.success){
      console.warn("Dropping malformed download-progress event", parsed.error.message);
      return;
    }
    if(!roomPublicKeys.has(parsed.data.publicKey)){
      console.warn("Dropping download-progress event from a machine not in the room");
      return;
    }
    progressListeners.onDownloadProgress?.(parsed.data);
  })

  bridge.onEvent("all-download", (data)=>{
    heartbeat.heartBeat();
    const state = stateTracker.get();
    if(state.state !== "all-download") throw new Error("Invalid State");
    resolve({
      finalSelection: state.finalSelection,
      downloadResults: state.downloadResults,
    });
  })

  bridge.onEvent("error", (error)=>{
    console.error("room error", error);
    downloadAbort.abort();
    reject(error);
  })

  // .finally()'s returned promise mirrors promise's rejection - it has to
  // be observed here too, or a failed room leaves an unhandled rejection.
  promise.finally(()=>{
    heartbeat.stop();
    progressThrottle.cancel();
    stateTracker.set({ state: "ended" });
  }).catch(()=>{});

  // Only fires once the whole room succeeds (selection + downloads) - doesn't
  // block "all-decryption-for-user-final"'s response, and a broken/misbehaving
  // indexing plugin can't stop the room, so failures here are only logged.
  promise.then(()=>{
    const userSelections = Object.fromEntries(
      Object.entries(decryptedSelections).map(([playerId, input])=>[playerId, input.userSelection])
    );
    const localPlayers = Object.keys(ownSelections).map((index)=>`${ownMachinePublicKey}:${index}`);
    onGameComplete?.({ lockConfig, localUsers: localPlayers, userSelections });
    return pluginRuntime.pieceSort.handleFullSelection({ lockConfig, localUsers: localPlayers, userSelections });
  }).catch((e)=>{
    console.error("piece-selection-sort handleFullSelection failed", e);
  });

  return Promise.race([
    promise,
    heartbeat.promise.then(()=>{
      bridge.sendEvent("error", "Heartbeat Timeout");
      downloadAbort.abort();
      throw new Error("Heartbeat Timeout")
    })
  ]);
}

const PluginCheckSchema = z.object({ pluginManifestCommit: z.string().nullable() });

const EncryptedSelectionSchema: ZodType<Record<MachinePublicKey, EncryptedValue["encryptedValue"]>> = z.record(z.string(), z.string());

const DecryptionKeySchema: ZodType<Record<MachinePublicKey, string>> = z.record(z.string(), z.string());

const MachinePayloadSchema: ZodType<MachinePayload> = z.object({
  selections: z.record(z.string(), UserSelectionSchema),
  randomSeed: z.string(),
});


function trackHeartbeat(maxTimeout: number){
  const { resolve, promise } = Promise.withResolvers<void>();
  let to = setTimeout(resolve, maxTimeout);

  return {
    promise,
    heartBeat: ()=>{
      clearTimeout(to);
      to = setTimeout(resolve, maxTimeout);
    },
    stop: ()=>{
      clearTimeout(to);
    }
  }
}

class StateTracker {
  constructor(
    private state: RoomState,
    private listeners: ProgressListeners,
  ){}
  set(newState: RoomState){
    this.state = newState;
    this.listeners.onState?.(newState.state);
  }
  get(){
    return this.state;
  }
}
// Local player indexes must be "0", "1", ... "n-1" with no gaps or other
// spellings ("01", "-0", "1.0"), so PlayerIds (`${publicKey}:${index}`) are
// predictable from each machine's playerCount.
export function assertLocalPlayerIndexes(keys: Array<string>){
  const expected = new Set(keys.map((_, index)=>String(index)));
  if(new Set(keys).size !== keys.length || !keys.every((key)=>expected.has(key))){
    throw new Error("Invalid Player Indexes");
  }
}
