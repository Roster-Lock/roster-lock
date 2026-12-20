import { MessageBridge } from "@roster-lock/utils";
import {
  MATCHMAKER_BRIDGE_PATHS,
  InstallGameLauncherPluginRequest, InstallGameLauncherPluginResponse,
  GetInstalledGameLauncherPluginsResponse,
  GetIdentityResponse,
  RequestSelectionRequest, RequestSelectionResponse,
  UpdateGameLauncherSettingsRequest, UpdateGameLauncherSettingsResponse,
  ValidateGameConfigRequest, ValidateGameConfigResponse,
  EnsureLatestGameLauncherBinaryRequest, EnsureLatestGameLauncherBinaryResponse,
  InitiateRelayEvent,
  MatchStatusEvent,
  NavBindingsEvent, NavActionEvent, NavigateBackResponse,
} from "@roster-lock/types";

// This app is meant to run inside a host shell's <iframe> - it never talks
// to match-agent directly, only to its own matchmaker backend (titled-room)
// and to the host over this bridge. See
// core/types/src/v1/runtime/matchmaker-bridge for the full protocol
// rationale (why each call is shaped the way it is, and why raw key
// material never crosses it).
const bridge = new MessageBridge((message) => window.parent.postMessage(message, "*"));

window.addEventListener("message", (event) => {
  if (event.source !== window.parent) return;
  bridge.handleMessage(event.data).catch(() => {});
});

// Lets the host's waitForBridgeEvent(bridge, "ready", ...) handshake resolve
// once this app has actually mounted and is listening.
export function announceReady(): void {
  bridge.sendEvent(MATCHMAKER_BRIDGE_PATHS.ready, {});
}

export async function installGameLauncherPlugin(pluginName: string): Promise<void> {
  await bridge.sendRequest(
    MATCHMAKER_BRIDGE_PATHS.installGameLauncherPlugin,
    { pluginName } satisfies InstallGameLauncherPluginRequest
  ) as InstallGameLauncherPluginResponse;
}

export async function getInstalledGameLauncherPlugins(): Promise<GetInstalledGameLauncherPluginsResponse> {
  return await bridge.sendRequest(MATCHMAKER_BRIDGE_PATHS.getInstalledGameLauncherPlugins, {});
}

export async function getIdentity(): Promise<GetIdentityResponse> {
  return await bridge.sendRequest(MATCHMAKER_BRIDGE_PATHS.getIdentity, {});
}

export async function requestSelection(
  rosterLockConfig: RequestSelectionRequest["rosterLockConfig"], numPlayers: number, pluginName: string
): Promise<RequestSelectionResponse> {
  return await bridge.sendRequest(
    MATCHMAKER_BRIDGE_PATHS.requestSelection,
    { rosterLockConfig, numPlayers, pluginName } satisfies RequestSelectionRequest
  );
}

export async function updateGameLauncherSettings(pluginName: string, gameConfig: unknown): Promise<void> {
  await bridge.sendRequest(
    MATCHMAKER_BRIDGE_PATHS.updateGameLauncherSettings,
    { pluginName, gameConfig } satisfies UpdateGameLauncherSettingsRequest
  ) as UpdateGameLauncherSettingsResponse;
}

// Asks the host to run the installed plugin's own validateGameConfig (if it has one) against a
// proposed gameConfig/rosterConfig pairing - so a room can be rejected before it's ever created,
// using the real plugin logic running locally rather than a copy of its rules re-implemented here.
export async function validateGameConfig(
  pluginName: string, gameConfig: unknown, rosterConfig: ValidateGameConfigRequest["rosterConfig"]
): Promise<Array<string>> {
  const response: ValidateGameConfigResponse = await bridge.sendRequest(
    MATCHMAKER_BRIDGE_PATHS.validateGameConfig,
    { pluginName, gameConfig, rosterConfig } satisfies ValidateGameConfigRequest
  );
  return response.problems;
}

// Asks the host to bring the plugin's game up to the latest release before a
// room is created or joined, so everyone in it starts on the same build.
// Rejects only when there's no game at all to fall back to; a failed update
// with an older build still installed resolves with `error` set.
export async function ensureLatestGameLauncherBinary(pluginName: string): Promise<EnsureLatestGameLauncherBinaryResponse> {
  return await bridge.sendRequest(
    MATCHMAKER_BRIDGE_PATHS.ensureLatestGameLauncherBinary,
    { pluginName } satisfies EnsureLatestGameLauncherBinaryRequest
  );
}

export function initiateRelay(payload: InitiateRelayEvent): void {
  bridge.sendEvent(MATCHMAKER_BRIDGE_PATHS.initiateRelay, payload);
}

// The host's progress pushes for a match started by initiateRelay - including
// "error" when the host gave up on it (e.g. the relay refused this machine).
// Returns an unsubscribe.
export function onMatchStatus(handler: (status: MatchStatusEvent) => void): () => void {
  return bridge.onEvent(MATCHMAKER_BRIDGE_PATHS.matchStatus, handler);
}

// --- Keyboard/gamepad navigation (see NavBindingsEvent in matchmaker-bridge) ---
//
// Key presses inside this iframe never reach the host's window, so the
// host's Back/Menu keys are forwarded to it from here. Until the host sends
// its bindings, nothing is intercepted.
let navBindings: NavBindingsEvent | null = null;
bridge.onEvent(MATCHMAKER_BRIDGE_PATHS.navBindings, (next: NavBindingsEvent) => {
  navBindings = next;
});

// Same rule as the host: a single-character binding matches either case.
function matchesKey(key: string, binding: string): boolean {
  if (key.length === 1 && binding.length === 1) return key.toLowerCase() === binding.toLowerCase();
  return key === binding;
}

function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  return target instanceof HTMLInputElement && !["button", "checkbox", "radio", "submit", "reset", "range", "color", "file"].includes(target.type);
}

window.addEventListener("keydown", (e) => {
  if (!navBindings || isTyping(e.target)) return;
  let action: NavActionEvent["action"] | null = null;
  if (matchesKey(e.key, navBindings.back)) action = "back";
  else if (matchesKey(e.key, navBindings.menu)) action = "menu";
  if (!action) return;
  e.preventDefault();
  bridge.sendEvent(MATCHMAKER_BRIDGE_PATHS.navAction, { action } satisfies NavActionEvent);
});

// The host asks before treating Back as "leave the matchmaker page" - the
// current page answers via setBackHandler (see useBackHandler). No handler,
// or one returning false, means this app is at its top level.
let backHandler: (() => boolean) | null = null;
export function setBackHandler(handler: (() => boolean) | null): void {
  backHandler = handler;
}
bridge.onRequest(MATCHMAKER_BRIDGE_PATHS.navigateBack, (): NavigateBackResponse => ({
  handled: backHandler?.() ?? false,
}));
