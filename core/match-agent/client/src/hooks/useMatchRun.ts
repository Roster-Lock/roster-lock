import { useEffect, useRef, useState } from "react";
import { syncDownloadOverWebSocket, UserKeyPair, PluginVersionMismatch } from "@roster-lock/ts-client";
import {
  ROSTERLOCK_DOWNLOAD_STATE, RosterLockPeerDownloadUpdate, RosterLockV1Config, RosterLockV1SyncDLRequestUserToClient,
  UserSelection, MatchStatusEvent, GameEndedResult, ConnectionSetup, RoomMachine, rosterLockDownloadPieceKey,
} from "@roster-lock/types";
import { useIdentity } from "../context/IdentityContext";
import { useMatchAgent } from "../context/MatchAgentContext";
import { startGameLauncher, subscribeToGameProcesses } from "../api/matchAgent";
import { ensureBinaryConfigured } from "../bridge/ensureLatestBinary";

// What a match needs to run the sync-dl protocol and start the game, handed
// off by bridge/hostBridge.ts's initiateRelay handler once the matchmaker
// loaded in /match-making's <iframe> hands off a relay room.
export type MatchSession = {
  relay: { url: string, roomId: string },
  rosterConfig: RosterLockV1Config,
  gameLauncherPlugin: string,
  gameConfig: unknown,
  playerSelections: Record<number, UserSelection>,
  // The coordinator connecting the players (core/types' InitiateRelayEvent):
  // which kind and where. It - not the matchmaker - decides who hosts; this
  // machine's own settings for it come from match-agent.
  coordinator: ConnectionSetup,
  // A per-match relay identity the matchmaker minted (InitiateRelayEvent
  // ["machine"]); absent means this machine's own identity.
  machine?: { machineId: string, keys: UserKeyPair },
};

export type MatchPhase = MatchStatusEvent["status"];
export type PieceProgress = { pieceType: string, status: ROSTERLOCK_DOWNLOAD_STATE, progress: number, error?: string };

// One machine's downloads, built from the relay's tagged download-progress
// events. "waiting" until its first update arrives.
export type MachineDownload = {
  status: "waiting" | "downloading" | "complete" | "failed",
  pieces: Record<string, PieceProgress>,
  // 0-100, averaged over every piece seen so far.
  overall: number,
  error?: string,
};

export type MatchRunState = {
  phase: MatchPhase,
  error: string | null,
  roomState: string | null,
  // The publicKey this machine is in the room as (a per-match identity when
  // the matchmaker minted one) - picks this machine out of `downloads`.
  ownPublicKey: string,
  machines: Array<RoomMachine>,
  // Keyed by machine publicKey.
  downloads: Record<string, MachineDownload>,
  // This machine's own downloads' overall, 0-100.
  overall: number,
  // Set when this machine's plugins didn't match the room's pinned versions:
  // the room failed and the player has to update before joining another.
  pluginsOutOfDate: { relayUrl: string, mismatches: Array<PluginVersionMismatch> } | null,
};


function initialState(ownPublicKey: string): MatchRunState {
  return {
    phase: "selecting", error: null, roomState: null, ownPublicKey, machines: [], downloads: {}, overall: 0,
    pluginsOutOfDate: null,
  };
}

function emptyDownload(): MachineDownload {
  return { status: "waiting", pieces: {}, overall: 0 };
}

function applyDownloadUpdate(prev: MachineDownload, dl: RosterLockPeerDownloadUpdate): MachineDownload {
  if(dl.type === ROSTERLOCK_DOWNLOAD_STATE.downloadFullFailure){
    return { ...prev, status: "failed", error: dl.error };
  }
  if(dl.type === ROSTERLOCK_DOWNLOAD_STATE.downloadAllComplete){
    return { ...prev, status: "complete", overall: 100 };
  }
  const key = rosterLockDownloadPieceKey(dl);
  if(!key) return prev;
  const existing = prev.pieces[key];
  const progress = dl.type === ROSTERLOCK_DOWNLOAD_STATE.downloadProgress
    ? dl.progress
    : dl.type === ROSTERLOCK_DOWNLOAD_STATE.downloadFinished ? 100 : (existing?.progress ?? 0);
  const pieces = {
    ...prev.pieces,
    [key]: {
      pieceType: dl.pieceType,
      status: dl.type,
      progress,
      error: dl.type === ROSTERLOCK_DOWNLOAD_STATE.downloadFailure ? dl.error : undefined,
    },
  };
  // A failed piece doesn't fail the machine on its own - downloadFullFailure
  // is what says it gave up.
  const status = prev.status === "waiting" ? "downloading" : prev.status;
  return { ...prev, status, pieces, overall: averageProgress(pieces) };
}

function averageProgress(pieces: Record<string, PieceProgress>): number {
  const entries = Object.values(pieces);
  if (entries.length === 0) return 0;
  return entries.reduce((sum, p) => sum + p.progress, 0) / entries.length;
}

// Runs one match end to end: sync-dl (agreeing on selections and downloading
// pieces), then starting the game launcher, then watching the game process
// until it exits. Lives in pages/MatchMaking (not a page of its own) so the
// matchmaker iframe stays loaded the whole time - the progress view is just
// a lightbox the player can hide.
//
// A new session (different relay room) restarts everything; work still in
// flight for the previous one is ignored once it resolves.
export function useMatchRun(
  session: MatchSession | null,
  callbacks: {
    onStatus: (status: MatchStatusEvent) => void,
    onTrustedResult: (relayRoomId: string, result: GameEndedResult) => void,
  },
): MatchRunState | null {
  const identity = useIdentity();
  const matchAgent = useMatchAgent();
  const [state, setState] = useState<MatchRunState | null>(null);

  const latestCallbacks = useRef(callbacks);
  latestCallbacks.current = callbacks;

  const roomId = session?.relay.roomId ?? null;

  useEffect(() => {
    if (!session) {
      setState(null);
      return;
    }
    let cancelled = false;
    const relayRoomId = session.relay.roomId;
    const { url: agentUrl, authCode } = matchAgent.settings;
    const machine = session.machine ?? { machineId: identity.machineId, keys: identity.keys };

    let resultSent = false;
    let ended = false;

    const ownPublicKey = machine.keys.publicKey;
    // Filled in by sync-dl's onMachines, which arrives before any download
    // progress and so long before the game launcher needs it.
    let roomMachines: Array<RoomMachine> = [];

    const update = (fn: (prev: MatchRunState) => MatchRunState) => {
      if (cancelled) return;
      setState((prev) => fn(prev ?? initialState(ownPublicKey)));
    };
    const setPhase = (phase: MatchPhase, error?: string) => {
      if (cancelled) return;
      update((prev) => ({ ...prev, phase, error: error ?? null }));
      latestCallbacks.current.onStatus({
        relayRoomId, status: phase, ...(error ? { error } : {}),
      });
    };
    const sendResult = (result: GameEndedResult) => {
      if (cancelled || resultSent) return;
      resultSent = true;
      latestCallbacks.current.onTrustedResult(relayRoomId, result);
    };

    setState(initialState(ownPublicKey));
    latestCallbacks.current.onStatus({ relayRoomId, status: "selecting" });
    // match-agent's room starts at "plugin-check", then "user-selection", and only reaches
    // "user-download" once runSelection (which may run the roster's
    // untrusted selection scripts) has produced the final selection.
    let selecting = true;
    const onState = (roomState: string) => {
      update((prev) => ({ ...prev, roomState }));
      if (selecting && (roomState === "user-download" || roomState === "all-download")) {
        selecting = false;
        setPhase("downloading");
      }
    };

    // Subscribed before the game starts so a result can't slip past between
    // the start response and the subscription. The snapshot's `result` is the
    // fallback for a trustedResult event missed while reconnecting.
    const unsubscribe = subscribeToGameProcesses(
      agentUrl, authCode,
      (processes) => {
        const own = processes.find((p) => p.relayRoomId === relayRoomId);
        if (!own) return;
        if (own.result) sendResult(own.result);
        // Matched by relay room, not handleId: the exit can land before the
        // start request's response does.
        if (own.exited && !ended) {
          ended = true;
          setPhase("ended");
        }
      },
      () => {},
      (result) => {
        if (result.relayRoomId === relayRoomId) sendResult(result.result);
      },
    );

    const request: RosterLockV1SyncDLRequestUserToClient = {
      version: 1,
      relay: session.relay,
      machine,
      rosterConfig: session.rosterConfig,
      playerSelections: session.playerSelections,
    };

    // Every machine's updates arrive here, this one's included. Only this
    // machine's own full failure fails the match locally - a peer's shows on
    // its row (and the relay fails the room for everyone anyway).
    const onDownloadProgress = (dl: RosterLockPeerDownloadUpdate) => {
      const isOwn = dl.publicKey === ownPublicKey;
      update((prev) => {
        const download = applyDownloadUpdate(prev.downloads[dl.publicKey] ?? emptyDownload(), dl);
        return {
          ...prev,
          downloads: { ...prev.downloads, [dl.publicKey]: download },
          overall: isOwn ? download.overall : prev.overall,
        };
      });
      if (isOwn && dl.type === ROSTERLOCK_DOWNLOAD_STATE.downloadFullFailure) setPhase("error", dl.error);
    };
    const onMachines = (machines: Array<RoomMachine>) => {
      roomMachines = machines;
      update((prev) => ({ ...prev, machines }));
    };

    const onPluginsOutOfDate = (mismatches: Array<PluginVersionMismatch>) => {
      update((prev) => ({ ...prev, pluginsOutOfDate: { relayUrl: session.relay.url, mismatches } }));
    };

    // Runs alongside sync-dl so a first-run download doesn't add to the
    // start. Settles to the error (if any) so it can't reject unobserved.
    const binaryReady = ensureBinaryConfigured(agentUrl, authCode, session.gameLauncherPlugin)
      .then(() => null, (e: Error) => e);

    syncDownloadOverWebSocket(
      request, authCode,
      { onState, onDownloadProgress, onMachines, onPluginsOutOfDate },
      agentUrl,
    )
      .catch((e) => { throw new Error(`syncDownloadOverWebSocket (match-agent ${agentUrl}) failed: ${(e as Error).message}`); })
      .then(async (downloadResult) => {
        if (cancelled) return;
        const machines = roomMachines;
        if (machines.length === 0) throw new Error("match-agent never sent the room's machines");
        // sync-dl only resolves once the relay saw every machine finish, so
        // any row still short of that just missed its last update.
        update((prev) => ({
          ...prev,
          overall: 100,
          downloads: Object.fromEntries(machines.map((m) => [
            m.publicKey, { ...(prev.downloads[m.publicKey] ?? emptyDownload()), status: "complete" as const, overall: 100 },
          ])),
        }));

        setPhase("starting");
        const binaryError = await binaryReady;
        if (cancelled) return;
        if (binaryError) throw new Error(`Couldn't download the game for ${session.gameLauncherPlugin}: ${binaryError.message}`);
        const connectionConfig = { type: session.coordinator.type, url: session.coordinator.url };

        await startGameLauncher(agentUrl, authCode, session.gameLauncherPlugin, {
          connectionConfig,
          currentMachine: { machineId: machine.machineId, publicKey: machine.keys.publicKey, privateKey: machine.keys.privateKey },
          allMachines: machines,
          selectionResult: downloadResult,
          rosterConfig: session.rosterConfig,
          gameConfig: session.gameConfig,
          relayRoomId,
        });
        if (!ended) setPhase("playing");
      })
      .catch((e) => setPhase("error", (e as Error).message));

    return () => {
      cancelled = true;
      unsubscribe();
    };
    // Keyed on the relay room: a new session object for the same room (a
    // re-render) must not restart the download.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomId]);

  return state;
}
