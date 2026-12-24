import { HTTPRouter } from "../../utils/http-router";
import { WebSocketRouter } from "../../utils/websocket-router";

import { wsHandler } from "./room-handler-bridge/ws-handler";
import { httpHandler } from "./room-handler-bridge/http-handler";

import { getFilesOfAsset, getPieceFileContents } from "./file-routes";
import { ensurePieceDownloaded, ensurePieceDownloadedWs, listDownloadedPiecesDirect } from "./select";
import { listAvailableSortPlugins, sortListPlugin, gameComplete } from "./piece-sort";
import { createGameLauncherRouter } from "./game-launcher/router";
import { gameProcessesWs } from "./game-launcher/process";
import { getInputBindingsRoute, setInputBindingsRoute } from "./input-bindings";
import { IFolderDB, V1Env, ProcessHandleEntry, GameCompletionContext } from "./globals";
import { createProcessEvents } from "./globals/types";
import { PluginManager } from "@roster-lock/plugin-runtime";
import { syncRelayPlugins, PluginPinOptions } from "./plugin-pin";
import { gameTokenSelf } from "../../game-tokens/router";

export const createV1Routers = (
  fileDB: IFolderDB, pluginRuntime: PluginManager, configFilePath: string,
  pluginPin: PluginPinOptions = {},
)=>{
  const processHandles = new Map<string, ProcessHandleEntry>();
  const gameCompletionContext = new Map<string, GameCompletionContext>();
  const processEvents = createProcessEvents();
  const env: V1Env = {
    fileDB, pluginRuntime, configFilePath, processHandles, gameCompletionContext, processEvents,
    pluginPin,
  };
  // Split by who may call them: game routes take the auth code or a game
  // token (each checks the token's engine via requireEngineAccess); admin
  // routes take the auth code only. Mount game routers first - a game token
  // that misses every game route falls through to the admin gate and gets a
  // 403, so anything not listed here is admin-only by default.
  const gameHttpRouter = new HTTPRouter();
  const gameWsRouter = new WebSocketRouter();
  const adminHttpRouter = new HTTPRouter();
  const adminWsRouter = new WebSocketRouter();

  gameHttpRouter.get("/game-token/self", gameTokenSelf);
  gameHttpRouter.post("/sync-dl", httpHandler.bind(env));
  gameHttpRouter.put("/piece", ensurePieceDownloaded.bind(env))
  gameHttpRouter.post("/piece/asset-files", getFilesOfAsset.bind(env));
  gameHttpRouter.post("/piece/file-contents", getPieceFileContents.bind(env));
  gameHttpRouter.query("/piece/list-downloaded/direct", listDownloadedPiecesDirect.bind(env));
  gameWsRouter.mount("/sync-dl", wsHandler.bind(env));
  gameWsRouter.mount("/piece/ensure", ensurePieceDownloadedWs.bind(env));

  adminHttpRouter.post("/plugins/sync-relay", syncRelayPlugins.bind(env));
  // sort-list and game-complete are still WIP - admin-only until decided.
  adminHttpRouter.get("/piece/sort-list/available", listAvailableSortPlugins.bind(env));
  adminHttpRouter.post("/piece/sort-list/plugin/:pluginName", sortListPlugin.bind(env));
  adminHttpRouter.post("/game-complete", gameComplete.bind(env));
  adminHttpRouter.get("/input-bindings", getInputBindingsRoute.bind(env));
  adminHttpRouter.put("/input-bindings", setInputBindingsRoute.bind(env));
  adminHttpRouter.use("/game-launcher", createGameLauncherRouter(env));
  // WS counterpart to /game-launcher/processes above - pushes the same
  // listGameProcesses snapshot on every connect and again whenever it
  // changes, so a client (e.g. match-agent-client's Game page) doesn't have
  // to poll the HTTP route for status.
  adminWsRouter.mount("/game-launcher/processes", gameProcessesWs.bind(env));

  // env is returned alongside the routers (not just used to bind them) so a
  // caller - e.g. a test - can seed/inspect in-memory state like
  // gameCompletionContext directly, without needing a real relay server to
  // drive the room negotiation that would otherwise populate it.
  return { gameHttpRouter, gameWsRouter, adminHttpRouter, adminWsRouter, env };
}

