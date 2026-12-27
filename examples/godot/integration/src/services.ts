// The example's four services: folder-tar download provider, relay, WebRTC
// game coordinator and the hardcode-quick matchmaker, which registers itself
// with the relay before it starts answering. Local processes by default, or
// docker compose (see @roster-lock/example-utils' services.ts) - which runs
// docker-compose.yaml, so the environment below is local mode's.
import { join } from "node:path";
import {
  relayService, startServices as start, StackDefinition, RunningServices, StartOptions,
} from "@roster-lock/example-utils/integration";
import { EXAMPLE_DIR, LOCK_FILE, PIECES_DIR, PORTS, REPO_DIR } from "./paths.js";

// Example-only secrets, not real ones. The admin login is
// core/relay-server/cloudflare/wrangler.toml's, which the docker relay uses.
const COORDINATOR_API_KEY = "0".repeat(64);
const ADMIN = { username: "hello", password: "world" };

export type Services = RunningServices;

export const STACK: StackDefinition = {
  name: "godot",
  composeDir: EXAMPLE_DIR,
  services: [
    {
      name: "download-provider", port: PORTS.download, health: "/health",
      env: () => ({ PIECES_DIR }),
      local: () => ({ kind: "tsx", dir: join(REPO_DIR, "examples/services/download-provider/folder-tar") }),
    },
    relayService({ name: "relay", port: PORTS.relay, admin: ADMIN }),
    {
      name: "game-coordinator", port: PORTS.coordinator, health: "/health",
      env: () => ({ COORDINATOR_API_KEY }),
      local: () => ({ kind: "tsx", dir: join(REPO_DIR, "examples/services/game-coordinator/webrtc") }),
    },
    {
      name: "matchmaker", port: PORTS.matchmaker, health: "/health",
      dependsOn: ["relay", "game-coordinator"],
      env: (ctx) => ({
        LOCK_FILE,
        KEYS_FILE: join(ctx.scratch, "matchmaker-keys.json"),
        RELAY_SERVER_URL: ctx.url("relay"),
        // What games are told: the relay as they reach it.
        PUBLIC_RELAY_SERVER_URL: ctx.url("relay"),
        GAME_COORDINATOR_URL: ctx.url("game-coordinator"),
        COORDINATOR_API_KEY,
        RELAY_ADMIN_USERNAME: ADMIN.username,
        RELAY_ADMIN_PASSWORD: ADMIN.password,
      }),
      local: () => ({ kind: "tsx", dir: join(REPO_DIR, "examples/services/matchmaker/hardcode-quick") }),
    },
  ],
};

/** For the tests: quiet unless told otherwise. */
export function startServices(options: StartOptions = {}): Promise<Services> {
  return start(STACK, { quiet: true, ...options });
}
