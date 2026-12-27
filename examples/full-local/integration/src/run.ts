import * as os from "os";
import * as path from "path";
import { ProcessGroup, launchServices, ServicesLaunch, Mode, RelayVariant } from "@roster-lock/example-utils/integration";
import { STACK, playerUrls } from "./services";
import { startMatchAgent, buildGameHeadless, runPlayers } from "./run-game";

const MATCH_AGENT_CONFIG = {
  port: String(58732),
  authCode: "abc123"
};

/**
 * Full pipeline: match-agent, the services (registered), N game-headless
 * players, teardown. The services start after match-agent's build, which
 * rebuilds workspace packages they load (wrangler dev reloads on it).
 */
export async function runIntegration(numPlayers: number, options: { mode?: Mode, relay?: RelayVariant } = {}){
  const processes = new ProcessGroup();
  let services: ServicesLaunch | undefined;
  const stopServices = async () => { await services?.stop(); };
  processes.registerCleanupOnSignals(stopServices);

  try {
    const piecesFolder = processes.mkTempDir(path.join(os.tmpdir(), "roster-lock-pieces-"));
    await startMatchAgent(processes, { ...MATCH_AGENT_CONFIG, folder: piecesFolder });
    await buildGameHeadless();
    services = launchServices(STACK, options);
    const running = await services.started;

    await runPlayers(processes, numPlayers, MATCH_AGENT_CONFIG, playerUrls(running.urls));

    await processes.cleanup(stopServices);
  } catch(err){
    console.error("Integration run failed:", err);
    await processes.cleanup(stopServices);
    throw err;
  }
}
