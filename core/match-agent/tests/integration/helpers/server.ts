import { AddressInfo } from "node:net";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { join as pathJoin } from "node:path";
import { mkdir } from "node:fs/promises";

import { PluginManager } from "@roster-lock/plugin-runtime";
import { MatchAgentServer } from "../../../src/server";
import { mountApi } from "../../../src/mount-api";
import { openGameTokenStore, gameTokensFilePath } from "../../../src/game-tokens/store";
import { RateLimiter } from "../../../src/game-tokens/rate-limit";
import { getSQLite3FolderDB } from "../../../src/handle-room/version-1/globals/FolderDB";

// Mirrors the wiring in src/index.ts#startServer, but keeps a handle to the
// underlying MatchAgentServer/http.Server so tests can bind an ephemeral
// port and shut the server down - startServer() itself only returns the port.
export async function startTestServer(
  folder: string, authCode: string = randomUUID(), pluginDir?: string, rosterLockFolder?: string,
  options: { rateLimiter?: RateLimiter } = {},
) {
  const server = new MatchAgentServer();

  const pluginRuntime = await PluginManager.create(pluginDir ?? folder);
  const fileDB = getSQLite3FolderDB(folder, pluginRuntime);
  // No real match-agent.json is written for a test server - this just
  // gives input-bindings.ts somewhere (inside the test's own temp folder)
  // to resolve its sibling input-bindings.json against.
  const configFilePath = pathJoin(folder, "match-agent.json");
  const resolvedRosterLockFolder = rosterLockFolder ?? pathJoin(folder, "roster-locks");
  await mkdir(resolvedRosterLockFolder, { recursive: true });
  const gameTokens = openGameTokenStore(gameTokensFilePath(configFilePath));
  const { env } = mountApi(server, {
    authCode, fileDB, pluginRuntime, configFilePath,
    rosterLockFolder: resolvedRosterLockFolder,
    gameTokens,
    rateLimiter: options.rateLimiter,
  });
  server.httpRouter.get("/", ({ res }) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ hello: "world" }));
  });

  const nodeServer = server.listen(0);
  await once(nodeServer, "listening");
  const { port } = nodeServer.address() as AddressInfo;

  return {
    authCode,
    port,
    httpUrl: `http://localhost:${port}`,
    wsUrl: `ws://localhost:${port}`,
    rosterLockFolder: resolvedRosterLockFolder,
    // Exposes the same in-memory state the v1 routes themselves read/write
    // (e.g. gameCompletionContext) - lets a test seed or inspect it directly
    // rather than having to drive a real room negotiation (which needs an
    // actual relay server) just to set up a later request.
    env,
    gameTokens,
    close(): Promise<void> {
      return new Promise((resolve, reject) => {
        server.close((err?: Error) => {
          gameTokens.close();
          err ? reject(err) : resolve();
        });
      });
    },
  };
}

export type TestServer = Awaited<ReturnType<typeof startTestServer>>;

export async function errorBody(res: Response): Promise<{ error: string, context?: unknown }> {
  return res.json() as Promise<{ error: string, context?: unknown }>;
}
