
import {
  RosterLockV1SyncDLRequestUserToClient,
  RosterLockV1SyncDLRequestClientToAgent,
  RosterLockV1SyncDLResult,
} from "@roster-lock/types";
import { SIGNATURE } from "@roster-lock/utils";
import { runFetch } from "../utils/fetch";

import { ROSTERLOCK_MATCH_AGENT_URL } from "../constants/match-agent";

type PrivateKey = Parameters<typeof SIGNATURE.ASYMMETRIC.createSignature>[0];

export async function syncDownloadOverHTTP(
  {
    version,
    relay,
    machine,
    rosterConfig,
    playerSelections,
    gameControlledSelections,
  }: RosterLockV1SyncDLRequestUserToClient,
  gameToken: string,
  matchAgentUrl: string | URL = ROSTERLOCK_MATCH_AGENT_URL,
): Promise<RosterLockV1SyncDLResult>{
  if(version !== 1) throw new Error(`Unsupported Version ${version}`);
  const syncDLURL = new URL("/v1/sync-dl", matchAgentUrl);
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


  const response = await runFetch(gameToken, syncDLURL.href, {
    method: "POST",
    body: {
      relay: relay,
      machine: { timestamp, publicKey: machine.keys.publicKey, signature },
      rosterConfig,
      playerSelections,
      gameControlledSelections,
    } satisfies RosterLockV1SyncDLRequestClientToAgent
  });

  return await response.json() as RosterLockV1SyncDLResult;
}


