// The full-local example's services: folder-tar download provider, relay,
// the custom-quick matchmaker (registered with the relay once it's up) and
// the WebRTC game coordinator. Local processes by default, or docker compose
// (see @roster-lock/example-utils' services.ts) - which runs
// docker-compose.yaml, so the environment below is local mode's.
//
// Locally every URL is localhost; the rest of the configuration - the
// relay's admin login and the api key the matchmaker shares with the
// coordinator - is in services/env-vars/*.env, which docker-compose.yaml
// loads too.
import * as path from "node:path";
import {
  StackDefinition, relayService, loadEnvFiles, requireEnv,
} from "@roster-lock/example-utils/integration";
import { ENV_VARS_DIR, FULL_LOCAL_DIR, REPO_ROOT } from "./constants";

const config = loadEnvFiles(["relay.env", "game-coordinator.env"].map((file) => path.join(ENV_VARS_DIR, file)));
const ADMIN = {
  username: requireEnv("INITIAL_ADMIN_USERNAME", config),
  password: requireEnv("INITIAL_ADMIN_PASSWORD", config),
};
// The relay never gets it, only a per-room key derived from it (see
// examples/services/matchmaker/custom-quick/src/queue.ts).
const COORDINATOR_API_KEY = requireEnv("COORDINATOR_API_KEY", config);

export const STACK: StackDefinition = {
  name: "full-local",
  composeDir: FULL_LOCAL_DIR,
  services: [
    {
      name: "download-provider", port: 7342, health: "/health",
      env: () => ({ PIECES_DIR: path.join(FULL_LOCAL_DIR, "pieces") }),
      local: () => ({ kind: "tsx", dir: path.join(REPO_ROOT, "examples/services/download-provider/folder-tar") }),
    },
    relayService({ name: "relay-room", port: 7343, admin: ADMIN }),
    {
      name: "game-coordinator", port: 7345, health: "/health",
      env: () => ({ COORDINATOR_API_KEY }),
      local: () => ({ kind: "tsx", dir: path.join(REPO_ROOT, "examples/services/game-coordinator/webrtc") }),
    },
    {
      name: "match-maker", port: 7344, health: "/health",
      dependsOn: ["relay-room", "game-coordinator"],
      env: (ctx) => ({
        RELAY_SERVER_URL: ctx.url("relay-room"),
        PUBLIC_RELAY_SERVER_URL: ctx.url("relay-room"),
        // Named in each signed create-room call, so the relay must reach it.
        GAME_COORDINATOR_URL: ctx.url("game-coordinator"),
        COORDINATOR_API_KEY,
        KEYS_FILE: path.join(ctx.scratch, "matchmaker-keys.json"),
      }),
      local: () => ({ kind: "tsx", dir: path.join(REPO_ROOT, "examples/services/matchmaker/custom-quick") }),
    },
  ],
  // docker-compose.yaml's register-matchmaker service, locally.
  register: (ctx) => ({
    RELAY_SERVER_URL: ctx.url("relay-room"),
    MATCHMAKER_PUBLIC_KEY_URL: `${ctx.url("match-maker")}/public-key`,
    MATCHMAKER_NAME: "Simple Battle Matchmaking",
    INITIAL_ADMIN_USERNAME: ADMIN.username,
    INITIAL_ADMIN_PASSWORD: ADMIN.password,
  }),
};

/** The URLs the players and match-agent use. */
export function playerUrls(urls: Record<string, string>){
  return { matchmaker: urls["match-maker"], relayRoom: urls["relay-room"], gameCoordinator: urls["game-coordinator"] };
}
