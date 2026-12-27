import * as fs from "node:fs";
import * as path from "node:path";
import { runToCompletion } from "./process";
import type { ServiceContext, ServiceDefinition } from "./services";

// examples/utils/dist/integration -> the repo root, same from src/integration under tsx.
export const REPO_ROOT = path.resolve(__dirname, "../../../..");
const RELAY_DIR = path.join(REPO_ROOT, "core/relay-server");

export type RelayServiceOptions = {
  /** Its docker-compose service name. */
  name: string,
  port: number,
  admin: { username: string, password: string },
  /** More environment, e.g. SKIP_PLUGIN_CHECK. */
  env?: (ctx: ServiceContext) => Record<string, string | undefined>,
  dependsOn?: Array<string>,
};

/**
 * The relay, run locally as core/relay-server/single-host (plain Node, the
 * default) or core/relay-server/cloudflare (`--relay cloudflare`, under
 * wrangler dev - what production runs and what docker mode always builds).
 */
export function relayService(options: RelayServiceOptions): ServiceDefinition {
  return {
    name: options.name,
    port: options.port,
    health: "/api/v1/",
    dependsOn: options.dependsOn,
    env: (ctx) => ({
      // Example-only secret, not a real one (cloudflare's wrangler.toml has
      // the same value).
      JWT_SECRET: "0".repeat(64),
      INITIAL_ADMIN_USERNAME: options.admin.username,
      INITIAL_ADMIN_PASSWORD: options.admin.password,
      ...options.env?.(ctx),
    }),
    local: (ctx) => ctx.relay === "cloudflare"
      ? {
        kind: "wrangler", dir: path.join(RELAY_DIR, "cloudflare"),
        d1: { database: "roster-lock-db", schema: "./src/version-1/schema/tables.sql" },
      }
      : { kind: "tsx", dir: path.join(RELAY_DIR, "single-host") },
    // Both serve the admin client's build - and wrangler refuses to start
    // without its assets folder.
    prepare: async () => {
      if(fs.existsSync(path.join(RELAY_DIR, "client-admin/dist/index.html"))) return;
      console.log("Building the relay's admin client...");
      const code = await runToCompletion(
        "build", "pnpm", ["--filter", "@roster-lock/relay-admin", "run", "build"], { cwd: REPO_ROOT },
      );
      if(code !== 0) throw new Error("Building @roster-lock/relay-admin failed");
    },
  };
}
