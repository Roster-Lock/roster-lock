import { PluginManager } from "@roster-lock/plugin-runtime";
import { MatchAgentServer } from "./server";
import { corsMiddleware } from "./cors";
import { loopbackOnly } from "./loopback";
import { createAuth, validateAuthCode } from "./authentication";
import { createV1Routers } from "./handle-room/version-1";
import { IFolderDB } from "./handle-room/version-1/globals";
import { PluginPinOptions } from "./handle-room/version-1/plugin-pin";
import { createEditorV1Router } from "./editor-support";
import { createFileSystemRouter } from "./util-routers/file-system";
import { GameTokenStore } from "./game-tokens/store";
import { RateLimiter } from "./game-tokens/rate-limit";
import { createGameTokenAdminRouter } from "./game-tokens/router";

export type MountApiOptions = {
  authCode: string,
  fileDB: IFolderDB,
  pluginRuntime: PluginManager,
  configFilePath: string,
  rosterLockFolder: string,
  gameTokens: GameTokenStore,
  rateLimiter?: RateLimiter,
  pluginPin?: PluginPinOptions,
};

// Every API route, in one place, so startServer and the integration tests'
// server can't drift apart. Call before mounting anything else - the
// loopback/CORS middleware has to run first - and mount catch-alls (the
// client) after.
export function mountApi(server: MatchAgentServer, options: MountApiOptions){
  const {
    authCode, fileDB, pluginRuntime, configFilePath, rosterLockFolder, gameTokens, pluginPin,
  } = options;

  // "{/*path}" = path-to-regexp v8 catch-all; a bare "/" only matches the
  // root exactly, which would skip these on every real route.
  server.httpRouter.use("{/*path}", loopbackOnly);
  server.wsRouter.use("{/*path}", loopbackOnly);
  server.httpRouter.use("{/*path}", corsMiddleware);

  const auth = createAuth({ authCode, gameTokens, rateLimiter: options.rateLimiter });

  server.httpRouter.post("/validate-authcode", validateAuthCode(authCode));

  const v1 = createV1Routers(fileDB, pluginRuntime, configFilePath, pluginPin);
  server.httpRouter.use("/v1", auth.adminOrGame, v1.gameHttpRouter);
  server.wsRouter.use("/v1", auth.adminOrGame, v1.gameWsRouter);
  server.httpRouter.use("/v1", auth.adminOnly, v1.adminHttpRouter);
  server.wsRouter.use("/v1", auth.adminOnly, v1.adminWsRouter);

  // Config-editor support lives on its own version axis (/editor/v1) so the
  // room protocol (/v1) can move to /v2 without dragging the editor API along.
  server.httpRouter.use("/editor/v1", auth.adminOnly, createEditorV1Router(pluginRuntime, fileDB));

  // Outside /v1 entirely, same reasoning as /editor/v1 - this doesn't
  // touch the room protocol at all, and is bounded to rosterLockFolder
  // (see util-routers/file-system/resolve-within-root.ts), not anything
  // else match-agent's host filesystem happens to have.
  server.httpRouter.use("/util/file-system", auth.adminOnly, createFileSystemRouter(rosterLockFolder));

  server.httpRouter.use(
    "/admin/game-tokens", auth.adminOnly, createGameTokenAdminRouter(gameTokens, auth.rateLimiter),
  );

  return { env: v1.env, auth };
}
