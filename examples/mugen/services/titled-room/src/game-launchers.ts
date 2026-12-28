import { createShaFromJSON, SIGNATURE, SymmetricSignatureKey } from "@roster-lock/utils";
import { ROOM_WEBHOOK_KEY } from "@roster-lock/room-utils";
import { RosterLockV1Config, RoomCoordinator, RoomMachine } from "@roster-lock/types";
import { validateGameConfig } from "@roster-lock/game-launcher-ikemen-go/selection-validation";
import ikemenPackageJson from "@roster-lock/game-launcher-ikemen-go/package.json";
import { Env } from "./types";

// Read off the published package.json rather than imported from
// src/engineConfig.ts (which computes it via node:crypto synchronously - see
// that file's own comment): this project's tsconfig deliberately restricts
// `types` to @cloudflare/workers-types only, to catch exactly this kind of
// accidental Node-only dependency creeping into a Worker's type-checked
// surface - selection-validation.ts is written Node-free for the same
// reason, engineConfig.ts isn't. A plain JSON import has no such concern,
// and package.json's "roster-lock".engineSha is guarded against drifting
// from engineConfig.ts by that plugin's own test/engineConfig.test.ts.
const IKEMEN_ENGINE_SHA: string = ikemenPackageJson["roster-lock"].engineSha;

// This is mugen's own matchmaker (see docs/v2/ikemen-go/titled-room.md) - it
// only ever offers one game launcher, so this is the allowlist. There's no
// admin API/DB-backed registration anymore (that existed for a game-agnostic
// version of this service that no longer exists - see git history if a
// second game launcher ever needs to be supported here).
export const IKEMEN_PLUGIN_NAME = "@roster-lock/game-launcher-ikemen-go";

// Used by titled-room/client's Create.tsx to diff against the host's
// installed plugins (getInstalledGameLauncherPlugins) and offer an install
// button for whatever's missing.
export async function listAllowedGameLaunchers(): Promise<Array<{ pluginName: string }>> {
  return [{ pluginName: IKEMEN_PLUGIN_NAME }];
}

// A room may only be created for ikemen-go, and only when the roster
// config's own engine.pieceDefinitions actually hashes to
// IKEMEN_ENGINE_SHA - the same "Engine Sha" comparison
// plugins/game-launcher/ikemen-go/src/engineConfig/index.ts documents (a mismatch
// means the roster's piece layout doesn't match what the plugin structurally
// needs, e.g. a missing defName path variable).
export async function assertGameLauncherAllowed(pluginName: string, rosterConfig: any): Promise<void> {
  if (pluginName !== IKEMEN_PLUGIN_NAME) {
    throw new Error(`Game launcher "${pluginName}" is not allowed on this matchmaker`);
  }

  const pieceDefinitions = rosterConfig?.engine?.pieceDefinitions;
  if (!pieceDefinitions) {
    throw new Error("rosterConfig.engine.pieceDefinitions is required");
  }

  const actualSha = await createShaFromJSON(pieceDefinitions);
  if (actualSha !== IKEMEN_ENGINE_SHA) {
    throw new Error(`rosterConfig.engine.pieceDefinitions doesn't match "${pluginName}"'s expected engineSha`);
  }
}

// Server-side half of the same check a room-creation client already ran (see titled-room/client's
// Create.tsx, which calls the identical plugin function locally via match-agent's bridge) - a
// client that skips or is tricked out of that call shouldn't be able to create an invalid room
// anyway.
export async function assertGameConfigValid(
  pluginName: string, gameConfig: unknown, rosterConfig: RosterLockV1Config
): Promise<void> {
  if (pluginName !== IKEMEN_PLUGIN_NAME) return;

  const problems = await validateGameConfig(gameConfig, rosterConfig);
  if (problems.length > 0) {
    throw new Error(problems.join("; "));
  }
}

// The coordinator every player's match-agent connects to once the room
// starts - learned the same way as relayUrl, via the /room/start
// response/broadcast. Deployment-configured (env vars), not admin-managed -
// see wrangler.toml/Dockerfile. `webhookUrl` and `apiKey` are what this
// matchmaker vouches for the coordinator to the relay server with
// (coordinators aren't registered with the relay) - see relayCoordinatorFor.
export type GameCoordinatorConfig = { type: string, url: string, webhookUrl: string, apiKey: SymmetricSignatureKey };

// 64 hex chars when ENVIRONMENT=production; anything else just warns.
export function coordinatorApiKey(env: Pick<Env, "IKEMEN_COORDINATOR_API_KEY" | "ENVIRONMENT">) {
  return SIGNATURE.SYMMETRIC.checkKey(env.IKEMEN_COORDINATOR_API_KEY, {
    name: "IKEMEN_COORDINATOR_API_KEY", production: env.ENVIRONMENT === "production",
  });
}

// Mandatory: ikemen-go plays over direct-tcp, and direct-tcp always goes
// through a coordinator - a deployment without one can't run a match, so it
// fails here (room creation) rather than once a match starts.
export async function gameCoordinatorFor(env: Env, pluginName: string): Promise<GameCoordinatorConfig> {
  if (pluginName !== IKEMEN_PLUGIN_NAME) {
    throw new Error(`No game-launcher config for "${pluginName}"`);
  }
  if (
    !env.IKEMEN_COORDINATOR_TYPE || !env.IKEMEN_COORDINATOR_URL
    || !env.IKEMEN_COORDINATOR_WEBHOOK_URL || !env.IKEMEN_COORDINATOR_API_KEY
  ) {
    throw new Error(
      "This deployment has no game coordinator: set IKEMEN_COORDINATOR_TYPE, IKEMEN_COORDINATOR_URL, "
      + "IKEMEN_COORDINATOR_WEBHOOK_URL and IKEMEN_COORDINATOR_API_KEY"
    );
  }
  return {
    type: env.IKEMEN_COORDINATOR_TYPE,
    url: env.IKEMEN_COORDINATOR_URL,
    webhookUrl: env.IKEMEN_COORDINATOR_WEBHOOK_URL,
    apiKey: coordinatorApiKey(env),
  };
}

// The coordinator as the relay server sees it for one room: its webhook URLs
// and a key derived from the api key for just this room's roster and machines
// (ROOM_WEBHOOK_KEY) - the relay never gets the api key itself.
export async function relayCoordinatorFor(
  coordinator: GameCoordinatorConfig, room: { rosterConfigHash: string, machines: Array<RoomMachine> },
): Promise<RoomCoordinator> {
  const webhookKeyNonce = ROOM_WEBHOOK_KEY.generateNonce();
  return {
    successWebhookUrl: `${coordinator.webhookUrl}/webhook/room-complete`,
    failureWebhookUrl: `${coordinator.webhookUrl}/webhook/room-failure`,
    webhookKey: await ROOM_WEBHOOK_KEY.derive(coordinator.apiKey, {
      nonce: webhookKeyNonce, rosterConfigHash: room.rosterConfigHash, machines: room.machines,
    }),
    webhookKeyNonce,
  };
}
