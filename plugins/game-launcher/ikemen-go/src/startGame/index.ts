import { GameLauncherPlugin } from "@roster-lock/types";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { openSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { buildIkemenArgs, IkemenRoomConfig, IkemenNetplay } from "./buildArgs";
import { toProcessHandle } from "./processHandle";
import { resolveIkemenBinary } from "../binaryLocation";
import { resolveOfficialTeamMode } from "../selectionValidation";
import { resolveGameEndedResult } from "./gameResult";
import { connectDirectIp } from "@roster-lock/direct-ip-coordinator";

export { IkemenRoomConfig };

export const startGame: GameLauncherPlugin<IkemenRoomConfig>["startGame"] = async(
  binaryLocation, target, connectionConfig, args
)=>{
  const officialTeamMode = await resolveOfficialTeamMode(args.rosterConfig);
  const resolvedPath = resolveIkemenBinary(binaryLocation, target);

  // Ikemen netplays over plain TCP, so the players connect through the
  // direct-IP coordinator (the only connection mode this plugin lists): it
  // decides who hosts and what everyone else dials - localhost, a LAN
  // address, the host's public address, or this machine's end of a
  // peer-to-peer tunnel. Whatever it opened stays open until the game exits.
  const connection = await connectDirectIp(connectionConfig, args);
  const netplay: IkemenNetplay = connection.party === "host"
    ? { party: "host", port: connection.port }
    : { party: "client", hostIp: connection.hostIp, port: connection.port };
  const closeConnection = () => { connection.close().catch(() => {}); };
  try {
    return spawnIkemen(binaryLocation, resolvedPath, netplay, args, officialTeamMode, closeConnection);
  } catch(e){
    closeConnection();
    throw e;
  }
}

function spawnIkemen(
  installRoot: string, resolvedPath: string, netplay: IkemenNetplay, args: Parameters<typeof startGame>[3],
  officialTeamMode: Awaited<ReturnType<typeof resolveOfficialTeamMode>>, closeConnection: () => void,
){
  // Ikemen resolves data/, external/ and save/ relative to the working
  // directory, not to its own executable, so it runs from the install root
  // (binaryLocation) - which on macOS is not the executable's folder (it's
  // inside the .app; Ikemen's own bundle_run.sh cds to the .app's parent the
  // same way). Without this it dies on "external/script/main.lua: no such
  // file or directory" wherever match-agent happened to be started from.
  const cwd = installRoot;
  // A fresh OS temp dir per spawn, not cwd - binaryLocation (and so cwd)
  // is an ordinary match-agent-wide setting with
  // no guarantee of being unique per process (only examples/mugen/integration's
  // test harness happens to give each simulated player its own install copy).
  // Two real matches sharing one install would otherwise clobber each other's
  // files here - merely confusing for stdout/stderr, but silently wrong for
  // the result log below (reading back the other match's WinSide).
  const runDir = mkdtempSync(join(tmpdir(), "roster-lock-ikemen-"));
  // Captured rather than ignored - Ikemen's own stdout/stderr is the only
  // way to see *why* a netplay connection failed (timeout, version
  // mismatch, etc.) instead of just observing a black/frozen window with no
  // diagnostic.
  const stdout = openSync(join(runDir, "stdout.log"), "a");
  const stderr = openSync(join(runDir, "stderr.log"), "a");
  // Ikemen's own -log end-of-match result dump (WinSide etc.), read back
  // below once the process exits to report a result via args.gameEnded.
  const logFile = join(runDir, "result-log.txt");
  const cliArgs = buildIkemenArgs(netplay, args, officialTeamMode, logFile);
  const child = spawn(resolvedPath, cliArgs, {
    cwd,
    detached: true,
    stdio: ["ignore", stdout, stderr],
  });
  // Detached + unref so the launching process (match-agent, or whatever
  // called startGame) doesn't have to stay alive for Ikemen to keep running.
  child.unref();

  const handle = toProcessHandle(child);
  handle.onExit(closeConnection);
  handle.onCrash(closeConnection);
  handle.onExit(async ()=>{
    try {
      const result = await resolveGameEndedResult(logFile, args);
      if(result) args.gameEnded(result);
    } catch(e){
      // The log may not exist at all if Ikemen crashed before writing it -
      // best-effort, same as the rest of this plugin's process lifecycle.
      console.error(`ikemen-go: couldn't determine match result from "${logFile}"`, e);
    }
  });

  return handle;
}
