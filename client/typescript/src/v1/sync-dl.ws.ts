
import {
  RosterLockV1SyncDLRequestUserToClient,
  RosterLockV1SyncDLRequestClientToAgent,
  RosterLockV1SyncDLResult,
  RosterLockPeerDownloadUpdate,
  RoomMachine,
} from "@roster-lock/types";
import WebSocket from "isomorphic-ws";
import { MessageBridge, SIGNATURE, waitForBridgeEvent } from "@roster-lock/utils";

type PrivateKey = Parameters<typeof SIGNATURE.ASYMMETRIC.createSignature>[0];

import { ROSTERLOCK_MATCH_AGENT_URL } from "../constants/match-agent";

type ProgressListeners = Partial<{
  onState: (state: string)=>void,
  // Every machine in the room's updates (this one's included), each tagged
  // with the publicKey of the machine it's about.
  onDownloadProgress: (update: RosterLockPeerDownloadUpdate)=>void,
  // The room's machines - arrives once, before any download progress.
  onMachines: (machines: Array<RoomMachine>)=>void,
  // This machine's plugins don't match the room's pinned versions. The
  // request rejects right after; the player has to update plugins (restart
  // match-agent, or update from match-agent-client) before joining another room.
  onPluginsOutOfDate: (mismatches: Array<PluginVersionMismatch>)=>void,
}>

export type PluginVersionMismatch = { package: string, installedVersion: string | null, pinnedVersion: string };

export async function syncDownloadOverWebSocket(
  {
    version,
    relay,
    machine,
    rosterConfig,
    playerSelections,
    gameControlledSelections,
  }: RosterLockV1SyncDLRequestUserToClient,
  gameToken: string,
  progressListeners: ProgressListeners = {},
  matchAgentUrl: string | URL = ROSTERLOCK_MATCH_AGENT_URL,
): Promise<RosterLockV1SyncDLResult>{
  if(version !== 1) throw new Error(`Unsupported Version ${version}`);
  const syncDLURL = new URL("/v1/sync-dl", matchAgentUrl);
  if(!["http:", "https:"].includes(syncDLURL.protocol)){
    throw new Error("Expecting The match agent url to be http or https");
  }
  syncDLURL.protocol = syncDLURL.protocol === "https:" ? "wss:" : "ws";
  syncDLURL.searchParams.set("authorization", gameToken);
  const timestamp = Date.now();
  const signature = await SIGNATURE.ASYMMETRIC.createSignature(
    machine.keys.privateKey as PrivateKey,
    {
      service: 'room-ws',
      roomId: relay.roomId,
      publicKey: machine.keys.publicKey,
      timestamp: timestamp,
    }
  );

  const ws = new WebSocket(syncDLURL.href);
  const bridge = new MessageBridge((message)=>ws.send(JSON.stringify(message)));
  ws.addEventListener("message", (event)=>{
    bridge.handleMessage(JSON.parse(event.data.toString()));
  });

  bridge.onEvent("room-state", (state)=>{
    progressListeners.onState?.(state);
  });
  bridge.onEvent("download-progress", (update)=>{
    progressListeners.onDownloadProgress?.(update);
  });
  bridge.onEvent("room-machines", (machines)=>{
    progressListeners.onMachines?.(machines);
  });
  bridge.onEvent("plugins-out-of-date", (mismatches)=>{
    progressListeners.onPluginsOutOfDate?.(mismatches);
  });

  try {
    await waitForBridgeEvent(bridge, "ready", 10_000);

    return await bridge.sendRequest(
      "connect-to-relay", {
        relay: relay,
        machine: { timestamp, publicKey: machine.keys.publicKey, signature },
        rosterConfig,
        playerSelections,
        gameControlledSelections,
      } satisfies RosterLockV1SyncDLRequestClientToAgent
    ) as RosterLockV1SyncDLResult;

  }finally{
    ws.close();
  }
}
