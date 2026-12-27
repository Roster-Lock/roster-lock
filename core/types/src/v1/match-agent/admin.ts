// Response shapes of match-agent's admin routes (auth code only) - shared so
// the server builds them and match-agent-client reads them from one
// definition, and a change to either side is a compile error on the other.
import {
  AnyGameLauncherPlugin, CoordinatorType, SupportCheck, GameEndedResult, PiecePreview,
} from "../runtime";

// --- /v1/game-launcher ---

// What an admin's local match-agent reports back after installing a game-launcher
// plugin, so it can be submitted to a Room Match Maker's games registry without
// the registry ever having to install/execute the plugin itself.
export type AvailableGameLauncher = {
  pluginName: string,
  version: string,
  publicInfo: AnyGameLauncherPlugin["publicInfo"],
  supportedConnectionModes: AnyGameLauncherPlugin["supportedConnectionModes"],
  // Whether it runs on this machine (match-agent's own host) - canSupport's
  // answer. The machines it runs on at all are publicInfo.supportedPlatforms.
  support: SupportCheck,
  // Whether the plugin can download its own game executable (getBinary), so
  // match-agent can keep it current instead of the player picking a folder.
  downloadable: boolean,
  engineSha: AnyGameLauncherPlugin["engineSha"],
  // Room-shared - this is the half that gets submitted to a Room Match Maker's
  // games registry.
  gameConfigSchema: AnyGameLauncherPlugin["gameConfigSchema"],
  // Per-machine - this half never leaves the machine. It's here so a local
  // settings UI can render a form for it (e.g. "where's your Ikemen binary?"),
  // not for submission to any registry. Each connection mode's userArgs
  // (in supportedConnectionModes) is the same kind of per-machine form.
  localConfigSchema: AnyGameLauncherPlugin["localConfigSchema"],
};

// Per-machine settings for one installed game-launcher plugin - binaryLocation
// plus whatever that plugin's own localConfigSchema describes. Lives under
// the plugin directory (see plugin-runtime's GameLauncher.configFilePath), not
// in match-agent's own config file.
//
// binaryLocation may be absolute or relative - see GameLauncher.resolveBinaryLocation
// for what a relative value resolves against and why (docs/v2/binary-location.md).
export type GameLauncherLocalSettings = {
  binaryLocation?: string,
  localConfig?: unknown,
  // This machine's userArgs for each of the plugin's connection modes, by
  // CoordinatorType - layered over the mode's defaultArgs when a game starts.
  connectionArgs?: Record<CoordinatorType, unknown>,
};

// Mirrors GameLauncherPlugin's version functions rather than restating their
// shape, so the interface can't drift from what plugins actually return.
export type GameLauncherVersion = Awaited<ReturnType<AnyGameLauncherPlugin["getLocalVersion"]>>;

// One subfolder of a plugin's getBinary dataDir - "a downloaded binary" is
// assumed to be exactly that: an immediate subdirectory of dataDir, since
// that's the only shape getBinary's own return value (one folder per call)
// and this listing (which only knows about folders, not whatever a plugin
// chooses to put inside one) can agree on without knowing a plugin's own
// internal layout.
export type DownloadedBinary = {
  binaryLocation: string,
  // Read fresh via the plugin's own getLocalVersion - always the truth about
  // what's actually in the folder right now, never stale bookkeeping. null if
  // getLocalVersion rejects it (a half-finished download, a folder someone
  // put something else into).
  version: GameLauncherVersion | null,
  // Whether this is the plugin's current active binaryLocation - a UI
  // listing these can warn before removing the one actually in use.
  active: boolean,
};

// GET /v1/game-launcher/:plugin/binaries - DownloadedBinary plus match-agent's
// own usage bookkeeping (GameLauncherPlugin has no way to report either).
export type DownloadedGameLauncherBinary = DownloadedBinary & {
  downloadedAt: number | null,
  lastUsedAt: number | null,
};

// "default" = the plugin's generic engine placeholder for a piece that isn't
// downloaded yet, null when neither produced anything.
export type PiecePreviewResult = {
  preview: PiecePreview | null,
  source: "piece" | "default" | null,
};

export type GameProcessSummary = {
  handleId: string,
  pluginName: string,
  exited: false | { code: number },
  relayRoomId: string,
  // Set once the plugin reported a winner (see TrustedGameResult).
  result: GameEndedResult | null,
};

// A result the game-launcher plugin read from the game itself (its
// gameEnded) - pushed by the processes WebSocket as a "trustedResult" event.
export type TrustedGameResult = {
  handleId: string,
  pluginName: string,
  relayRoomId: string,
  result: GameEndedResult,
};

// --- /v1/plugins/sync-relay ---

export type PluginMismatch = { package: string, installedVersion: string | null, pinnedVersion: string };

export type RelayPluginSyncResult = {
  // The relay's pinned commit of the official plugin manifest, or null when
  // the relay doesn't pin one.
  commit: string | null,
  // What the match-agent installed to match it - empty when it already did.
  installed: Array<PluginMismatch>,
};

// --- /v1/input-bindings ---

export type NavAction = "select" | "back" | "menu";
export type KeyboardBindings = Record<NavAction, string>;
export type GamepadBindings = Record<NavAction, number>;
export type InputBindings = { keyboard: KeyboardBindings, gamepad: GamepadBindings };

// --- /util/file-system/roster-lock ---

export type RosterLockFileSummary =
  | { name: string, path: string, status: "valid", title: string, engine: { name: string, version: string } }
  | { name: string, path: string, status: "invalid", reason: string }
  | { name: string, path: string, status: "other" };
export type RosterLockFolderListing = { path: string, files: Array<RosterLockFileSummary> };
