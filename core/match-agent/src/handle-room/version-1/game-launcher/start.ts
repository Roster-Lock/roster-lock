import { randomUUID } from "node:crypto";
import z, { ZodType } from "zod";
import { ConnectionSetup, StartGameArgs, isConnectionFailedError } from "@roster-lock/types";
import { jsonBody, HTTPRequestHandler, HTTPError } from "../../../utils/http-router";
import { V1Env, TrustedResult } from "../globals/types";
import { castLockConfig } from "../piece-sort";
import { requirePluginName, requireBinaryLocation, resolveTarget } from "./shared";
import { isConnectionSetupError } from "@roster-lock/plugin-runtime";

// Two failures surfaced with their own codes:
// - the connection setup doesn't fit this plugin (a coordinator it doesn't
//   support) or this machine's settings for it are invalid - 400;
// - connecting the players failed (a plugin throws ConnectionFailedError
//   from @roster-lock/types) - 502 with the coordinator's stage, so a client
//   can tell "the players' networks couldn't connect" from any other failure.
export async function startOrExplain<T>(start: ()=>Promise<T>): Promise<T> {
  try {
    return await start();
  } catch(e){
    if(isConnectionSetupError(e)){
      throw new HTTPError(400, e.message, { code: "invalid_connection" });
    }
    if(isConnectionFailedError(e)){
      throw new HTTPError(502, e.message, { code: "connection_failed", stage: e.stage });
    }
    throw e;
  }
}

// What a caller (the matchmaker, through the browser) names: which
// coordinator, and where. This machine's own settings for it (userArgs) are
// added by GameLauncher.startGame (plugin-runtime) from its stored settings -
// a caller never supplies them.
export const connectionSetupSchema: ZodType<ConnectionSetup> = z.object({
  type: z.string().min(1),
  url: z.url(),
}).strict();

// Everything StartGameArgs needs except currentMachine.privateKeyFile (a
// match-agent-managed temp file, not something a caller ever supplies).
// currentMachine's raw privateKey *is* client-supplied here: only
// the browser holds it, and GameLauncher.startGame is what turns it into the
// restrictive-permission temp file plugins actually receive.
type StartGameBody = {
  connectionConfig: ConnectionSetup,
  currentMachine: { machineId: string, publicKey: string, privateKey: string },
  allMachines: unknown,
  selectionResult: unknown,
  rosterConfig: unknown,
  gameConfig: unknown,
  relayRoomId: string,
}

const startGameBodySchema: ZodType<StartGameBody> = z.object({
  connectionConfig: connectionSetupSchema,
  currentMachine: z.object({
    machineId: z.string(), publicKey: z.string(), privateKey: z.string(),
  }).strict(),
  allMachines: z.unknown(),
  selectionResult: z.unknown(),
  rosterConfig: z.unknown(),
  gameConfig: z.unknown(),
  relayRoomId: z.string(),
}).strict();

export const startGameLauncher: HTTPRequestHandler = async function(
  this: V1Env, { req, res }, routeInfo
){
  const pluginName = requirePluginName(routeInfo);
  const binaryLocation = await requireBinaryLocation(this, pluginName);
  const target = resolveTarget(routeInfo);

  const body = await jsonBody(req);
  const parseResult = startGameBodySchema.safeParse(body);
  if(!parseResult.success) throw new HTTPError(400, "Bad Form", parseResult.error);
  const { connectionConfig, currentMachine, allMachines, selectionResult, gameConfig, relayRoomId } = parseResult.data;
  const rosterConfig = castLockConfig(parseResult.data.rosterConfig);

  // Minted before startGame so gameEnded (which can only fire after this
  // handler has registered the handle below) can name the process.
  const handleId = randomUUID();
  const handle = await startOrExplain(()=>this.pluginRuntime.gameLauncher.startGame(pluginName, binaryLocation, target, connectionConfig, {
    currentMachine,
    allMachines: allMachines as StartGameArgs<unknown>["allMachines"],
    selectionResult: selectionResult as StartGameArgs<unknown>["selectionResult"],
    rosterConfig,
    gameConfig,
    relayRoomId,
    gameEnded: (result)=>{
      // Pushed to clients first, independent of piece-sort bookkeeping below:
      // a matchmaker reporting the winner shouldn't depend on it.
      const entry = this.processHandles.get(handleId);
      if(entry) entry.result = result;
      const trusted: TrustedResult = { handleId, pluginName, relayRoomId, result };
      this.processEvents.trustedResult.emit(trusted);
      this.processEvents.changed.emit();

      const ctx = this.gameCompletionContext.get(relayRoomId);
      if(!ctx){
        console.error(`No game-completion context for relayRoomId "${relayRoomId}"`);
        return;
      }
      this.gameCompletionContext.delete(relayRoomId);
      this.pluginRuntime.pieceSort.handleGameComplete({ ...ctx, result }).catch((e)=>{
        console.error("piece-selection-sort handleGameComplete failed", e);
      });
    },
  }));
  // Resolved to the same absolute path listBinaries reports (binaryLocation
  // above is whatever raw form is stored - see resolveBinaryLocation's own
  // docs) - otherwise a downloaded-and-used binary's usage row would never
  // match what GET /binaries looks up, and lastUsedAt would never populate
  // for the one case this bookkeeping actually exists for. Best-effort - a
  // bookkeeping failure here shouldn't take down a game that already
  // started successfully.
  this.fileDB.recordBinaryUsed(
    pluginName, this.pluginRuntime.gameLauncher.resolveBinaryLocation(binaryLocation)
  ).catch((e)=>{
    console.error("Failed to record binary usage", e);
  });

  this.processHandles.set(handleId, { pluginName, handle, relayRoomId });
  // onExit/onCrash rather than polling handle.exited - these are the only
  // moments a process's status can actually change after this point, and
  // gameProcessesWs's subscribers need to hear about it as it happens.
  handle.onExit(()=>this.processEvents.changed.emit());
  handle.onCrash(()=>this.processEvents.changed.emit());
  this.processEvents.changed.emit();

  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ handleId }));
}
