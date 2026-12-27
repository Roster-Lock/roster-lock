// The mugen example's services: folder-tar download provider, relay,
// auth-naive, titled-room (the matchmaker, registered with the relay once
// it's up) and the direct-IP coordinator. Local processes by default (the
// Workers under wrangler dev), or docker compose (see
// @roster-lock/example-utils' services.ts) - which runs docker-compose.yaml,
// so the environment below is local mode's.
//
// Locally every URL is localhost; the rest of the configuration - the
// relay's admin login, titled-room's signing keys and the api key it shares
// with the coordinator - is in services/env-vars/*.env, which
// docker-compose.yaml loads too.
import * as path from "node:path";
import {
  StackDefinition, relayService, loadEnvFiles, requireEnv, runToCompletion, publicUrls,
} from "@roster-lock/example-utils/integration";
import { ENV_VARS_DIR, MUGEN_DIR, REPO_ROOT } from "./constants";

const config = loadEnvFiles(
  ["relay.env", "titled-room.env", "coordinator.env"].map((file) => path.join(ENV_VARS_DIR, file)),
);
const ADMIN = {
  username: requireEnv("INITIAL_ADMIN_USERNAME", config),
  password: requireEnv("INITIAL_ADMIN_PASSWORD", config),
};
const COORDINATOR_API_KEY = requireEnv("COORDINATOR_API_KEY", config);
const TITLED_ROOM_DIR = path.join(MUGEN_DIR, "services/titled-room");

export const STACK: StackDefinition = {
  name: "mugen",
  composeDir: MUGEN_DIR,
  services: [
    {
      name: "download-provider", port: 7442, health: "/health",
      env: () => ({ PIECES_DIR: path.join(MUGEN_DIR, "pieces") }),
      local: () => ({ kind: "tsx", dir: path.join(REPO_ROOT, "examples/services/download-provider/folder-tar") }),
    },
    relayService({
      name: "relay-room", port: 7443, admin: ADMIN,
      // Rooms skip the plugin-check step: the match-agents install plugins
      // from this checkout, so their versions needn't match the official
      // manifest. (single-host sends no pin without PLUGIN_MANIFEST_COMMIT,
      // which match-agent treats the same.)
      env: () => ({ SKIP_PLUGIN_CHECK: config.SKIP_PLUGIN_CHECK }),
    }),
    {
      name: "auth-naive", port: 7444, health: "/health",
      local: () => ({
        kind: "wrangler", dir: path.join(REPO_ROOT, "examples/services/auth-naive"),
        d1: { database: "roster-lock-auth-naive-service-db", schema: "./src/db/schema.sql" },
      }),
    },
    {
      // Which game launcher it allows (ikemen-go) is hardcoded; its
      // coordinator is configured here (see titled-room's game-launchers.ts).
      name: "titled-room", port: 7445, health: "/health",
      dependsOn: ["relay-room", "auth-naive"],
      env: (ctx) => ({
        RELAY_SERVER_URL: ctx.url("relay-room"),
        PUBLIC_RELAY_SERVER_URL: ctx.url("relay-room"),
        AUTH_SERVICE_URL: ctx.url("auth-naive"),
        MATCHMAKER_PUBLIC_KEY: requireEnv("MATCHMAKER_PUBLIC_KEY", config),
        MATCHMAKER_SECRET_KEY: requireEnv("MATCHMAKER_SECRET_KEY", config),
        IKEMEN_COORDINATOR_TYPE: requireEnv("IKEMEN_COORDINATOR_TYPE", config),
        // Named to the relay in each create-room call - the relay calls it.
        IKEMEN_COORDINATOR_WEBHOOK_URL: ctx.url("direct-ip-coordinator"),
        // Handed to the players' match-agents.
        IKEMEN_COORDINATOR_URL: ctx.url("direct-ip-coordinator"),
        // What titled-room's Dockerfile renames COORDINATOR_API_KEY to.
        IKEMEN_COORDINATOR_API_KEY: COORDINATOR_API_KEY,
      }),
      local: () => ({
        kind: "wrangler", dir: TITLED_ROOM_DIR,
        d1: { database: "roster-lock-titled-room-db", schema: "./src/db/schema.sql" },
      }),
      // wrangler serves the client's build (its assets binding), with the
      // public URLs baked in - docker-compose.yaml passes the same as build args.
      prepare: async (ctx) => {
        console.log("Building titled-room's client...");
        const code = await runToCompletion("build", "pnpm", ["run", "build:client"], {
          cwd: TITLED_ROOM_DIR,
          env: {
            ...process.env,
            VITE_AUTH_SERVICE_URL: ctx.url("auth-naive"),
            VITE_TITLED_ROOM_URL: ctx.url("titled-room"),
          },
        });
        if(code !== 0) throw new Error("Building titled-room's client failed");
      },
    },
    {
      name: "direct-ip-coordinator", port: 7446, health: "/health",
      env: () => ({ COORDINATOR_API_KEY }),
      local: () => ({ kind: "wrangler", dir: path.join(REPO_ROOT, "services/direct-ip-coordinator/server") }),
    },
  ],
  // docker-compose.yaml's register-matchmaker service, locally.
  register: (ctx) => ({
    RELAY_SERVER_URL: ctx.url("relay-room"),
    MATCHMAKER_PUBLIC_KEY: requireEnv("MATCHMAKER_PUBLIC_KEY", config),
    MATCHMAKER_NAME: "titled-room-mugen",
    INITIAL_ADMIN_USERNAME: ADMIN.username,
    INITIAL_ADMIN_PASSWORD: ADMIN.password,
  }),
};

/** The services' public URLs - what the players, browsers and match-agents use. */
export const URLS = publicUrls(STACK);
