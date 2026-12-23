import { RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { MessageBridge, waitForBridgeEvent } from "@roster-lock/utils";
import {
  MATCHMAKER_BRIDGE_PATHS,
  InstallGameLauncherPluginRequest, InstallGameLauncherPluginResponse,
  GetInstalledGameLauncherPluginsResponse,
  GetIdentityResponse,
  RequestSelectionRequest, RequestSelectionResponse,
  UpdateGameLauncherSettingsRequest, UpdateGameLauncherSettingsResponse,
  ValidateGameConfigRequest, ValidateGameConfigResponse,
  InitiateRelayEvent, MatchStatusEvent, TrustedResultEvent,
  EnsureLatestGameLauncherBinaryRequest, EnsureLatestGameLauncherBinaryResponse,
  CheckGameLauncherBinaryRequest, CheckGameLauncherBinaryResponse,
  TestConnectionRequest, TestConnectionResponse,
  NavBindingsEvent, NavActionEvent, NavigateBackResponse,
} from "@roster-lock/types";
import { checkBinary, ensureLatestBinary } from "./ensureLatestBinary";
import { UserKeyPair } from "@roster-lock/ts-client";
import { listAvailableGameLaunchers, testGameLauncherConnection, validateGameLauncherGameConfig } from "../api/matchAgent";
import { PlayerSlot } from "../context/JoinSettingsContext";
import { MatchSession } from "../hooks/useMatchRun";

export type PendingLightbox = (
  | { type: "install", pluginName: string, resolve: () => void, reject: (e: Error) => void }
  | {
      type: "selection", rosterConfig: RequestSelectionRequest["rosterLockConfig"], numPlayers: number,
      pluginName: string, resolve: (v: RequestSelectionResponse) => void, reject: (e: Error) => void,
    }
);

// Host-side half of the matchmaker bridge protocol (see
// core/types/src/v1/runtime/matchmaker-bridge) - one instance per connection
// attempt (`connectionId`), considered connected once the guest signals
// "ready" (mirrors the "wait for the other side's bridge to come up"
// handshake @roster-lock/ts-client's sync-dl.ws.ts uses over WebSocket, just
// over postMessage here).
//
// The listener must be up before the guest can post anything: guests announce
// "ready" as soon as they mount, which is usually *before* the iframe's load
// event fires. So the bridge is built in a layout effect in the same commit
// that mounts the <iframe> - not on onLoad, where "ready" would already have
// been dropped and the handshake would time out.
export function useHostBridge(args: {
  iframeRef: RefObject<HTMLIFrameElement | null>,
  // Changes per connection attempt (and the <iframe> is keyed on it); -1 = none.
  connectionId: number,
  matchAgent: { url: string, authCode: string },
  identityKeys: UserKeyPair,
  machineId: string,
  playerSlots: Array<PlayerSlot>,
  onInitiateRelay: (session: MatchSession) => void,
  // The host's keyboard Back/Menu keys, pushed to the guest so it can
  // forward those presses (see NavBindingsEvent).
  navBindings: NavBindingsEvent,
  onNavAction: (action: NavActionEvent["action"]) => void,
}) {
  const { iframeRef, connectionId, navBindings } = args;

  const [pendingLightbox, setPendingLightbox] = useState<PendingLightbox | null>(null);
  const [connected, setConnected] = useState(false);
  const [connectionError, setConnectionError] = useState(false);
  const bridgeRef = useRef<MessageBridge | null>(null);
  const pendingGameConfigRef = useRef<unknown>(undefined);
  const pendingSelectionRef = useRef<Record<number, unknown> | null>(null);

  // Stable across renders via refs, so the bridge's onRequest handlers
  // always see current props without needing to be torn down/rebuilt.
  const latest = useRef(args);
  latest.current = args;

  useLayoutEffect(() => {
    setConnected(false);
    setConnectionError(false);
    if (connectionId === -1) return;
    let active = true;

    const bridge = new MessageBridge((message) => {
      iframeRef.current?.contentWindow?.postMessage(message, "*");
    });
    bridgeRef.current = bridge;

    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      bridge.handleMessage(event.data).catch(() => {});
    };
    window.addEventListener("message", onMessage);

    bridge.onRequest(MATCHMAKER_BRIDGE_PATHS.installGameLauncherPlugin, ({ pluginName }: InstallGameLauncherPluginRequest) => {
      return new Promise<InstallGameLauncherPluginResponse>((resolve, reject) => {
        setPendingLightbox({ type: "install", pluginName, resolve: () => resolve({}), reject: (e) => reject(e) });
      });
    });

    bridge.onRequest(MATCHMAKER_BRIDGE_PATHS.getInstalledGameLauncherPlugins, async (): Promise<GetInstalledGameLauncherPluginsResponse> => {
      const runners = await listAvailableGameLaunchers(latest.current.matchAgent.url, latest.current.matchAgent.authCode);
      return runners.map((r) => ({ id: r.pluginName, version: r.version, gameConfigSchema: r.gameConfigSchema }));
    });

    bridge.onRequest(MATCHMAKER_BRIDGE_PATHS.getIdentity, (): GetIdentityResponse => ({
      publicKey: latest.current.identityKeys.publicKey,
      machineId: latest.current.machineId,
      playerCount: latest.current.playerSlots.length,
    }));

    bridge.onRequest(
      MATCHMAKER_BRIDGE_PATHS.requestSelection,
      ({ rosterLockConfig, numPlayers, pluginName }: RequestSelectionRequest) => {
        return new Promise<RequestSelectionResponse>((resolve, reject) => {
          setPendingLightbox({
            type: "selection",
            rosterConfig: rosterLockConfig,
            numPlayers,
            pluginName,
            resolve: (selection) => {
              pendingSelectionRef.current = selection;
              resolve(selection);
            },
            reject: (e) => reject(e),
          });
        });
      }
    );

    bridge.onRequest(
      MATCHMAKER_BRIDGE_PATHS.updateGameLauncherSettings,
      ({ gameConfig }: UpdateGameLauncherSettingsRequest): UpdateGameLauncherSettingsResponse => {
        pendingGameConfigRef.current = gameConfig;
        return {};
      }
    );

    bridge.onRequest(
      MATCHMAKER_BRIDGE_PATHS.validateGameConfig,
      async ({ pluginName, gameConfig, rosterConfig }: ValidateGameConfigRequest): Promise<ValidateGameConfigResponse> => {
        const problems = await validateGameLauncherGameConfig(
          latest.current.matchAgent.url, latest.current.matchAgent.authCode, pluginName, gameConfig, rosterConfig
        );
        return { problems };
      }
    );

    bridge.onRequest(
      MATCHMAKER_BRIDGE_PATHS.ensureLatestGameLauncherBinary,
      ({ pluginName }: EnsureLatestGameLauncherBinaryRequest): Promise<EnsureLatestGameLauncherBinaryResponse> => {
        return ensureLatestBinary(latest.current.matchAgent.url, latest.current.matchAgent.authCode, pluginName);
      }
    );

    bridge.onRequest(
      MATCHMAKER_BRIDGE_PATHS.checkGameLauncherBinary,
      ({ pluginName }: CheckGameLauncherBinaryRequest): Promise<CheckGameLauncherBinaryResponse> => {
        return checkBinary(latest.current.matchAgent.url, latest.current.matchAgent.authCode, pluginName);
      }
    );

    bridge.onRequest(
      MATCHMAKER_BRIDGE_PATHS.testConnection,
      ({ pluginName, coordinator }: TestConnectionRequest): Promise<TestConnectionResponse> => {
        return testGameLauncherConnection(
          latest.current.matchAgent.url, latest.current.matchAgent.authCode, pluginName, coordinator
        );
      }
    );

    bridge.onEvent(MATCHMAKER_BRIDGE_PATHS.initiateRelay, (payload: InitiateRelayEvent) => {
      if (!pendingSelectionRef.current) return;
      latest.current.onInitiateRelay({
        relay: payload.relay,
        rosterConfig: payload.rosterConfig,
        gameLauncherPlugin: payload.gameLauncherPlugin,
        gameConfig: pendingGameConfigRef.current,
        playerSelections: pendingSelectionRef.current as MatchSession["playerSelections"],
        coordinator: payload.coordinator,
        ...(payload.machine ? { machine: payload.machine } : {}),
      });
    });

    bridge.onEvent(MATCHMAKER_BRIDGE_PATHS.navAction, ({ action }: NavActionEvent) => {
      if (action === "back" || action === "menu") latest.current.onNavAction(action);
    });

    waitForBridgeEvent(bridge, MATCHMAKER_BRIDGE_PATHS.ready, 15_000)
      .then(() => { if (active) setConnected(true); })
      .catch(() => { if (active) setConnectionError(true); });

    return () => {
      active = false;
      window.removeEventListener("message", onMessage);
      bridgeRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectionId]);

  useEffect(() => {
    if (!connected) return;
    bridgeRef.current?.sendEvent(MATCHMAKER_BRIDGE_PATHS.navBindings, navBindings satisfies NavBindingsEvent);
  }, [connected, navBindings.back, navBindings.menu]);

  // Gives the guest first say on a Back press (see NavigateBackRequest).
  // Anything but an explicit handled: true - no bridge yet, a guest without
  // the handler, or one that doesn't answer in time - counts as unhandled,
  // so Back can never get stuck on an unresponsive matchmaker.
  const navigateBack = async (): Promise<boolean> => {
    const bridge = bridgeRef.current;
    if (!bridge || !connected) return false;
    const timeout = new Promise<NavigateBackResponse>((resolve) => setTimeout(() => resolve({ handled: false }), 2_000));
    try {
      const response = await Promise.race([
        bridge.sendRequest(MATCHMAKER_BRIDGE_PATHS.navigateBack, {}) as Promise<NavigateBackResponse>,
        timeout,
      ]);
      return response?.handled === true;
    } catch {
      return false;
    }
  };

  // The install request settles when the install itself finishes, independently of the
  // lightbox closing - a promise only settles once, so closeInstallLightbox's "cancelled"
  // rejection is a no-op after either of these already ran.
  const resolveInstall = () => {
    if (pendingLightbox?.type === "install") pendingLightbox.resolve();
  };

  const rejectInstall = (e: Error) => {
    if (pendingLightbox?.type === "install") pendingLightbox.reject(e);
  };

  const closeInstallLightbox = () => {
    if (pendingLightbox?.type === "install") pendingLightbox.reject(new Error("cancelled"));
    setPendingLightbox(null);
  };

  const resolveSelectionLightbox = (selection: RequestSelectionResponse) => {
    if (pendingLightbox?.type === "selection") pendingLightbox.resolve(selection);
    setPendingLightbox(null);
  };

  const cancelSelectionLightbox = () => {
    if (pendingLightbox?.type === "selection") pendingLightbox.reject(new Error("cancelled"));
    setPendingLightbox(null);
  };

  // Host -> guest pushes about the match initiateRelay started. Dropped when
  // no bridge is up (the iframe reloaded mid-match) - the guest re-derives
  // what it needs from its own backend in that case.
  const sendMatchStatus = (status: MatchStatusEvent) => {
    bridgeRef.current?.sendEvent(MATCHMAKER_BRIDGE_PATHS.matchStatus, status);
  };
  const sendTrustedResult = (result: TrustedResultEvent) => {
    bridgeRef.current?.sendEvent(MATCHMAKER_BRIDGE_PATHS.trustedResult, result);
  };

  return {
    connected, connectionError, pendingLightbox, sendMatchStatus, sendTrustedResult, navigateBack,
    resolveInstall, rejectInstall, closeInstallLightbox, resolveSelectionLightbox, cancelSelectionLightbox,
  };
}
