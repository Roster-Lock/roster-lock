
import { RosterLockV1Config } from "../../lock";
import { RosterLockV1SyncDLResult } from "../../request";
import { RoomMachine } from "../../relay";
import { PlayerId, Sha256 } from "../../shared";
import type { AnySchema, JSONSchemaType } from "ajv";

// Which coordinator connects the players' machines - e.g. "direct-ip"
// (@roster-lock/direct-ip-coordinator). A string, not a closed union: new
// coordinators live in services/ (e.g. services/direct-ip-coordinator), and a game launcher
// lists the ones it supports (GameLauncherPlugin.supportedConnectionModes).
export type CoordinatorType = string;

// One coordinator a game launcher can connect through. userArgs are this
// machine's own settings for it (a port, a hosting preference, ...), set by
// the player through a form rendered from the schema (@rjsf/core) and
// stored by match-agent - never chosen by a matchmaker.
export type ConnectionModeOption<T = any> = {
  title: string,
  description: string,
  userArgs: AnySchema,
  defaultArgs: T,
  // Optional: checks whether this machine can connect through the
  // coordinator at config.url with its own userArgs (e.g. can other players
  // reach its hosting port) - before a match depends on it. The result is
  // the coordinator's own shape (JSON-serializable): match-agent passes it
  // back untouched to whoever asked (a matchmaker, which picked this
  // coordinator and so knows how to read it). Network knowledge stays with
  // the coordinator, never with match-agent.
  testConnection?: (config: ConnectionConfig & { userArgs: T }) => Promise<unknown>,
};

// Mirrors NodeJS.Platform/NodeJS.Architecture (node_modules/@types/node's
// process.d.ts) rather than importing them - this package deliberately
// carries no @types/node dependency since it's also consumed by browser
// code (see package.json's empty "types" compiler option). A caller with
// @types/node can still pass process.platform/process.arch straight
// through unchanged.
export type PlatformName = (
  "aix" | "android" | "darwin" | "freebsd" | "haiku" | "linux" |
  "openbsd" | "sunos" | "win32" | "cygwin" | "netbsd"
);
export type ArchName = (
  "arm" | "arm64" | "ia32" | "loong64" | "mips" | "mipsel" |
  "ppc64" | "riscv64" | "s390x" | "x64"
);

// What a caller resolves a multi-platform binaryLocation bundle against -
// see docs/v2/binary-location.md.
export type PlatformTarget = {
  platform: PlatformName,
  arch: ArchName,
};

// What a matchmaker hands match-agent's start-game route: which coordinator
// the match uses and where it is. The coordinator - not the matchmaker -
// decides who hosts and how everyone connects. A matchmaker may pick
// different coordinators for different kinds of match (say, peer-to-peer
// for casual play, a relay for ranked).
export type ConnectionSetup = {
  type: CoordinatorType,
  url: string,
};

// What GameLauncherPlugin.startGame receives: the setup plus this machine's
// own userArgs for that coordinator (its stored settings over the mode's
// defaultArgs, checked against userArgs' schema). The plugin connects
// through the coordinator itself.
export type ConnectionConfig = ConnectionSetup & {
  userArgs: unknown,
};

// Thrown from GameLauncherPlugin.startGame when the coordinator couldn't
// connect the players' machines. `stage` is the coordinator's own name for
// where it broke (direct-ip-coordinator: "coordinator", "pairing" or
// "webrtc"), so a matchmaker can tell a player's network problem from a
// service problem. Checked by `code`, not instanceof: the plugin and its
// caller may hold different copies of this package.
export class ConnectionFailedError<Stage extends string = string> extends Error {
  readonly code = "connection_failed";
  constructor(message: string, readonly stage: Stage) {
    super(message);
    this.name = "ConnectionFailedError";
  }
}

export function isConnectionFailedError(error: unknown): error is ConnectionFailedError {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "connection_failed";
}

export type GameProcessHandle = {
  // Fires when the process this plugin is directly watching exits - not
  // necessarily the same as "the game is over". Some games are started via
  // an intermediary (a platform launcher, a wrapper script) that spawns the
  // real game and exits 0 once it's handed off; for those, onExit only means
  // the hand-off succeeded, not that play has ended - the plugin may have no
  // handle to the actual game process at all. A plugin watching the real
  // game process directly (e.g. spawning the engine binary itself, like
  // ikemen-go does) can report both meaningfully; one that can't should say
  // so in its publicInfo rather than let callers assume more than it can
  // promise.
  exited: false | { code: number },
  onExit: (cb: (code: number | null) => void) => void,
  onCrash: (cb: (error: Error) => void) => void,
  // Best-effort - may not actually be able to stop the game if it's already
  // handed off to a process this plugin no longer has a handle to.
  stop: () => Promise<void>,
};

// What a game-launcher plugin reports back once it's determined how a match
// ended (e.g. by parsing an engine-specific end-of-match log). The framework's
// own gameEnded implementation (see StartGameArgs.gameEnded) is what fans
// this out to installed piece-selection-sort plugins' handleGameComplete.
//
// Results differ by game - a fighting game has winners, a racing game a
// finishing order - so `value` is whatever the game produces. A matchmaker
// built for a game reads `value` directly. `kind` names the shape of `value`,
// so a consumer that doesn't know the game (piece-selection-sort plugins)
// can still use results of a shape it recognises, and so a logged result
// says what it is. The well-known kinds are below; anything else is the
// game's own.
export type GameEndedResult = {
  kind: string,
  value: unknown,
};

export const GAME_RESULT_KINDS = {
  // value: { winners: Array<PlayerId> } - everyone else lost.
  winners: "winners",
  // value: { placements: Array<Array<PlayerId>> } - finishing order, best
  // first; players sharing an inner array tied.
  placement: "placement",
} as const;

export type WinnersResult = { kind: typeof GAME_RESULT_KINDS.winners, value: { winners: Array<PlayerId> } };
export type PlacementResult = { kind: typeof GAME_RESULT_KINDS.placement, value: { placements: Array<Array<PlayerId>> } };

function isStringArray(value: unknown): value is Array<string> {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

// The winners of a result of a well-known kind (a placement's first place),
// or null for a kind this doesn't know or a malformed value.
export function readWinners(result: GameEndedResult): Array<PlayerId> | null {
  const value = result.value as Record<string, unknown> | null;
  if (!value || typeof value !== "object") return null;
  if (result.kind === GAME_RESULT_KINDS.winners) {
    return isStringArray(value.winners) ? value.winners : null;
  }
  if (result.kind === GAME_RESULT_KINDS.placement) {
    const placements = value.placements;
    if (!Array.isArray(placements) || !placements.every(isStringArray)) return null;
    return placements[0] ?? [];
  }
  return null;
}

// What a game-launcher plugin's getPreview/useDefaultPreview resolve to -
// "image" covers every sprite-based engine (Ikemen included); "model" is
// here for a future 3D/voxel-based engine plugin to use without another
// type-level change, even though nothing implements it yet.
export type PiecePreview =
  | { kind: "image", dataUri: string }
  | { kind: "model", modelUri: string, textureUri: string };

export type StartGameArgs<T> = {
  // Handed to the game coordinator on the relay room's success webhook -
  // lets a plugin correlate itself back to that room if it ever needs to.
  relayRoomId: string,
  currentMachine: {
    machineId: string,
    publicKey: string,
    // A temp file - written with restrictive/owner-only permissions before
    // startGame is invoked, deleted once the returned GameProcessHandle
    // reports exit/crash - containing this machine's private key, for
    // plugins that need to sign messages to identify the user to a game
    // coordinator. Most games (Ikemen included) have no identity concept in
    // their own netcode and never touch this.
    //
    // Handled as a file the framework manages (see
    // @roster-lock/plugin-runtime's GameLauncher) rather than handing plugins
    // the raw key directly, so a plugin is safe by default even if it does
    // something careless with it - e.g. forwarding it into the spawned
    // process's argv/env would otherwise leak to other users via `ps`/`/proc`
    // on a shared machine (see docs/v2/test-environments.md's Internet Cafe
    // / Arcade targets). A plugin that does need to hand the game itself an
    // identity can still pass this same file path through unchanged.
    privateKeyFile: string,
  },
  allMachines: Array<RoomMachine>,
  selectionResult: RosterLockV1SyncDLResult,
  rosterConfig: RosterLockV1Config,
  // Room-shared settings every participant agreed to at room-creation time
  // (e.g. team mode, round time). Validated against gameConfigSchema.
  gameConfig: T,
  // Called by the plugin once it knows how the match ended. Not every
  // plugin can always determine this (a crash before any result is
  // recorded, a game with no win/loss concept) - simply never calling it is
  // "no result", the same conservative default every piece-selection-sort
  // plugin already assumes for handleGameComplete.
  gameEnded: (result: GameEndedResult) => void,
};

// Whether a game launcher can run on a particular machine - see
// GameLauncherPlugin.canSupport. `reason` is for the player ("Ikemen GO
// v1.0.0 has no Intel Mac build").
export type SupportCheck =
  | { supported: true }
  | { supported: false, reason: string };

export type GameLauncherPlugin<T> = {
  name: string,
  publicInfo: {
    title: string,
    description: string,
    // The machines this game runs on, for a player to see before installing
    // anything ("Windows x64, Linux x64, macOS Apple Silicon"). Display only:
    // whether it runs on *this* machine is canSupport's answer.
    supportedPlatforms: Array<PlatformTarget>,
  },
  // The coordinators this plugin's startGame can connect players through, by
  // CoordinatorType - usually imported from the coordinator's own package
  // (e.g. services/direct-ip-coordinator). Only list one startGame genuinely
  // handles: a matchmaker refuses a match whose coordinator isn't here.
  supportedConnectionModes: Record<CoordinatorType, ConnectionModeOption>,
  // Identifies which RosterLockEngineConfig["pieceDefinitions"] shape this
  // plugin was built against - a hash of that shape alone (not engine.name,
  // engine.version, or engine.officialSelections, which are roster-author
  // choices, not part of what the plugin structurally needs). Before a room
  // can be created, this is compared against the same hash computed over the
  // roster config's own engine.pieceDefinitions ("Engine Sha" in
  // docs/v2/ikemen-go/general-plan.md) - a mismatch means the plugin's
  // assumptions about piece layout (e.g. ikemen-go's defName path variable)
  // don't hold for that roster.
  engineSha: Sha256,
  // JSON Schema for StartGameArgs["gameConfig"]. Set even when empty ({}).
  gameConfigSchema: JSONSchemaType<T>,
  // JSON Schema for this plugin's other per-machine settings (e.g. a
  // preferred direct-tcp port). Excludes binaryLocation, which every Game
  // Runner has by definition - see the functions below. Set even when empty.
  localConfigSchema: AnySchema,
  // Can this game run on `target` (usually the player's own machine)? Asked
  // before anything is installed - no binaryLocation - so a player knows
  // ahead of time, and a matchmaker can tell them before they join a room.
  // May look further than the platform/arch (an OS version, the upstream
  // release actually having a build for it); a "no" carries the reason.
  canSupport: (target: PlatformTarget) => Promise<SupportCheck>,

  // binaryLocation is resolved locally (e.g. from match-agent's own config)
  // and is what "disabled until configured" is about - every function below
  // needs it pointed at something real to do anything useful. As of
  // docs/v2/binary-location.md it's the root of a multi-platform bundle, not
  // a path to one executable - each function below that needs a concrete
  // binary resolves `target` against it itself; the layout convention for
  // doing that is the plugin's own to define.
  //
  // `target` is required everywhere a concrete binary has to be resolved,
  // rather than any function defaulting to "the current host" implicitly -
  // see docs/v2/binary-location.md's "Platform targeting per function" for
  // why (getSupportedVersion is the one exception, since it's a
  // platform-agnostic upstream-metadata query).
  getLocalVersion: (binaryLocation: string, target: PlatformTarget) => Promise<{ title: string, id: string }>,
  // Knowing binaryLocation can help (e.g. picking a release channel), but
  // this is expected to mostly be a network call, not a local read. No
  // target - the answer ("what's the latest upstream version") doesn't vary
  // by platform.
  getSupportedVersion: (binaryLocation: string) => Promise<{ title: string, id: string }>,
  // Optional - a plugin without one just means no in-app download; the user
  // finds a build themselves and points binaryLocation at it by hand.
  //
  // Deliberately doesn't take a binaryLocation - unlike every other
  // function here, this one *acquires* a binary rather than operating on
  // an already-configured one, so there's nothing yet to resolve when it's
  // called. `dataDir` is a folder this plugin alone owns (not something a
  // user sees or configures - see docs/v2/binary-location.md), under which
  // the plugin lays out its own versioned subfolders however it likes;
  // getBinary's caller (match-agent) persists whatever path comes back as
  // the new active binaryLocation. Because every call gets to choose its
  // own subfolder, nothing stops a plugin from downloading more than one
  // version into `dataDir` over time and leaving them sitting side by
  // side - a later call never has to overwrite an earlier one just because
  // they share a root.
  //
  // `target` is a floor, not a ceiling: the call guarantees at least that
  // platform/arch is covered by whatever it returns, but a plugin may
  // include other platforms' binaries in the same returned folder too as a
  // side effect (e.g. one upstream artifact that already bundles every
  // platform) - callers never loop over publicInfo.supportedPlatforms to force full
  // coverage themselves. Likewise a plugin whose engine needs more than
  // just the one executable (e.g. a sibling asset pack) fetches/extracts
  // everything it needs into that same returned folder in one call,
  // rather than this interface growing a separate hook per asset kind.
  getBinary?: (dataDir: string, target: PlatformTarget) => Promise<{ binaryLocation: string }>,
  // Checks whether binaryLocation actually has a usable binary for `target`
  // - "does the binary this host would run actually exist at the resolved
  // path" (and on POSIX, is it executable) - so a caller can surface a
  // plugin-authored reason (e.g. "no linux-x64 build in this folder")
  // instead of a raw ENOENT/spawn error from startGame. Takes the same
  // target startGame will actually receive, since that's the call it's
  // answering for.
  validateBinaryLocation: (
    binaryLocation: string, target: PlatformTarget
  ) => Promise<{ valid: true } | { valid: false, message: string }>,

  // Reports problems with a gameConfig/rosterConfig combination before a room is created (e.g. a
  // team-mode override incompatible with the selection config's declared character count) - empty
  // array means no problems found. Optional: a plugin with no meaningful pre-creation checks (or
  // nothing beyond what gameConfigSchema already covers) just omits it. Unlike every other function
  // here, this one may run somewhere other than the local host - both the matchmaker client
  // (running in a browser via match-agent's bridge) and, for plugins that opt in, the matchmaker
  // server itself may call it directly, so a plugin implementing this must keep its own module
  // free of Node-only (or otherwise non-portable) imports.
  validateGameConfig?: (gameConfig: T, rosterConfig: RosterLockV1Config) => Promise<Array<string>>,

  // Best-effort live preview of a piece pulled from its actual downloaded
  // assets (e.g. Ikemen's own select-screen portrait sprite), for the
  // selection screen's hover/focus preview - distinct from RosterLockPiece
  // .humanInfo.image, which is a roster-author-supplied thumbnail available
  // before anything is downloaded. undefined means "no preview available for
  // this piece" (unsupported sprite format, no convention for this pieceType,
  // etc.) - callers fall back to humanInfo.image. pieceFolder is always a
  // completed download's real on-disk folder, resolved by match-agent the same
  // way DownloadResult["folder"] is - never a piece that's still downloading.
  getPreview?: (
    pieceType: string, pathVariables: Record<string, string>, pieceFolder: string
  ) => Promise<PiecePreview | undefined>,

  // Generic, piece-independent placeholder shown while a piece hasn't been
  // downloaded yet at all (so getPreview has no folder, and no piece-specific
  // pathVariables value like defName means anything, to read from) - e.g. an
  // engine-branded silhouette. Optional; a plugin without one just means
  // match-agent reports no preview for an undownloaded piece, and the
  // selection screen falls back to the roster piece's own humanInfo.image
  // instead (the same fallback used when a *downloaded* piece's getPreview
  // comes back empty). Takes pieceType alone, in case a plugin wants a
  // different placeholder per piece type (e.g. character vs. stage).
  useDefaultPreview?: (pieceType: string) => Promise<PiecePreview | undefined>,

  startGame: (
    binaryLocation: string, target: PlatformTarget, connectionConfig: ConnectionConfig, args: StartGameArgs<T>
  ) => Promise<GameProcessHandle>,
};

// GameLauncherPlugin<T> is for *implementing* a plugin, where T (the plugin's
// own gameConfig shape) is known and worth enforcing at both
// gameConfigSchema and startGame. A caller that's just routing to *some*
// installed plugin by name (match-agent, plugin-runtime's GameLauncher) never
// knows T - it received the plugin dynamically, and gameConfig is exactly
// what gameConfigSchema exists to describe/validate at runtime instead.
//
// GameLauncherPlugin<any> alone doesn't work for that: T=any is right for the
// startGame/StartGameArgs positions (the usual erasure for storing/calling
// a value whose real generic argument varies per plugin instance - see
// PluginTypeMap["untrusted-script"]'s UntrustedScript<any> for the same
// pattern elsewhere), but it also leaks into gameConfigSchema, turning it
// into JSONSchemaType<any> - not the same thing as "some JSON Schema", and
// not what a caller that never touches T actually wants. localConfigSchema
// (AnySchema, no generic) is already the right shape for "opaque schema a
// caller passes through" - gameConfigSchema needs that same shape once T
// isn't known, hence the override below rather than just GameLauncherPlugin<any>.
export type AnyGameLauncherPlugin = Omit<GameLauncherPlugin<any>, "gameConfigSchema"> & {
  gameConfigSchema: AnySchema,
};
