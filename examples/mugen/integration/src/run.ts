import * as os from "os";
import * as path from "path";
import {
  ProcessGroup, runToCompletion, waitForHttpOk, cleanSpawnEnv, launchServices, ServicesLaunch, Mode, RelayVariant,
} from "@roster-lock/example-utils/integration";
import { STACK } from "./services";
import {
  installGameLauncherPlugin, installGameLauncherBinary, setGameLauncherSettings, stopAllGameProcesses,
} from "./lib/matchAgentGameLauncher";
import { setIkemenWindowSize } from "./lib/ikemenInstall";
import { readRecordedStats, waitForGameResult } from "./lib/matchResult";
import * as player from "./players/player";
import { REPO_ROOT, ROSTER_LOCK_PATH } from "./constants";
import { RosterLockV1Config } from "@roster-lock/types";
import { readFileSync } from "fs";

const IKEMEN_PLUGIN_NAME = "@roster-lock/game-launcher-ikemen-go";
const IKEMEN_PORT = 7500;
const AUTH_CODE = "mugen-abc123";
// Long enough for a person to play the match.
const MATCH_TIMEOUT_MS = 30 * 60 * 1000;

// Everything a match-agent installs, from this checkout rather than npm -
// the published versions lag behind. Its game launcher (ikemen-go) is one;
// the rest are what the roster lock needs: TS/JSON selection scripts and
// configs, http + tar to download pieces, and a piece-selection-sort plugin
// whose stats show the match result was recorded.
const REQUIRED_PLUGINS = [
  "plugins/untrusted/script/ts", "plugins/untrusted/config/json",
  "plugins/download/protocol/http", "plugins/download/archive/tar",
  "plugins/game-launcher/ikemen-go",
  "plugins/piece-selection-sort/highest-winrate-locally",
];

// One match-agent per player, like two real machines: each has its own
// temporary root (pieces, plugins and their data, config), installs its own
// plugins and its own Ikemen GO (the plugin's getBinary), downloads its own
// pieces, and records its own result. full-local's example uses 58732.
type Agent = {
  label: "host" | "client",
  port: number,
  // The host likes hosting, so the coordinator picks it (both are on this one
  // computer, so it'd connect them over localhost either way).
  hostPreference: "Likes Hosting" | "Willing to Host",
  url: string,
  pluginFolder: string,
};

/**
 * Full pipeline: the services (titled-room registered with the relay), a
 * match-agent per player (each installing its own plugins and Ikemen GO), a
 * one-round single match the player plays, then a check that each agent
 * recorded the result - and teardown.
 */
export async function runIntegration(options: { mode?: Mode, relay?: RelayVariant } = {}){
  const processes = new ProcessGroup();
  let services: ServicesLaunch | undefined;
  const stopServices = async () => { await services?.stop(); };
  processes.registerCleanupOnSignals(stopServices);

  try {
    // Before the services: it rebuilds workspace packages they load (and
    // wrangler dev reloads on that).
    await buildMatchAgent();
    services = launchServices(STACK, options);
    const { urls } = await services.started;
    const agents = await Promise.all([
      startMatchAgent(processes, "host", 58733, "Likes Hosting"),
      startMatchAgent(processes, "client", 58734, "Willing to Host"),
    ]);

    console.log("Each match-agent installing its plugins and Ikemen GO...");
    const binaryLocations = await Promise.all(agents.map((agent) => prepareAgent(agent)));

    // Opt-in, for side-by-side recording (e.g. a demo video) - see setIkemenWindowSize's own
    // docs for why this has to happen before launch, not as a post-launch resize. Half-width so
    // xdotool windowmove can then place both windows side by side without overlapping.
    if(process.env.IKEMEN_DEMO_LAYOUT){
      await Promise.all(binaryLocations.map((location) => setIkemenWindowSize(location, 960, 1040)));
    }

    const relayRoomId = await runPlayers(agents, urls);

    console.log("\nBoth Ikemen GO windows are up - play the round. Waiting for both match-agents to record the result...");
    await checkResults(agents, relayRoomId);
    await processes.cleanup(stopServices);
  } catch(err){
    console.error("Integration run failed:", err);
    await processes.cleanup(stopServices);
    throw err;
  }
}

async function buildMatchAgent(){
  console.log("Building match-agent...");
  const buildExit = await runToCompletion(
    "build", "pnpm", ["--filter", "@roster-lock/match-agent", "run", "build"], { cwd: REPO_ROOT }
  );
  if(buildExit !== 0) throw new Error("Failed to build match-agent");
}

async function startMatchAgent(
  processes: ProcessGroup, label: Agent["label"], port: number, hostPreference: Agent["hostPreference"],
): Promise<Agent> {
  // The agent's whole location in one temporary folder - nothing in the
  // developer's ~/roster-lock is read or written. An explicit --config-file
  // too: `listen` rewrites whatever config file it resolves to on startup.
  const root = processes.mkTempDir(path.join(os.tmpdir(), `roster-lock-mugen-${label}-`));
  const pluginFolder = path.join(root, "plugins");
  const url = `http://localhost:${port}`;
  console.log(`Starting the ${label}'s match-agent on ${url} (in ${root})...`);
  processes.spawnBackground(
    `match-agent:${label}`, process.execPath,
    [
      path.join(REPO_ROOT, "core/match-agent/dist/index.js"),
      "listen",
      "--port", String(port),
      "--auth-code", AUTH_CODE,
      "--piece-folder", path.join(root, "pieces"),
      "--plugin-folder", pluginFolder,
      "--config-file", path.join(root, "match-agent.json"),
      // The plugins this flow needs are installed from this repo below, and
      // the relay skips its plugin check (services/env-vars/relay.env).
      // Syncing to the official manifest and downloading Ikemen first runs
      // before listen() and blows past waitForHttpOk's timeout.
      "--no-plugin-sync",
      "--no-binary-sync",
    ],
    { env: cleanSpawnEnv() }
  );
  await waitForHttpOk(url, 15_000);
  // Before the agent itself is killed - its games are detached and would
  // otherwise be left open.
  processes.addBeforeKill(() => stopAllGameProcesses(url, AUTH_CODE));
  return { label, port, hostPreference, url, pluginFolder };
}

// Installs the agent's plugins (sequentially: installs write to the agent's
// one plugin manifest/node_modules and corrupt each other if they overlap),
// then has ikemen-go download and install Ikemen GO, then sets this player's
// hosting settings. Returns where Ikemen GO was installed.
async function prepareAgent(agent: Agent): Promise<string> {
  for(const pluginPath of REQUIRED_PLUGINS){
    await installGameLauncherPlugin(agent.url, AUTH_CODE, path.join(REPO_ROOT, pluginPath));
  }
  const { binaryLocation } = await installGameLauncherBinary(agent.url, AUTH_CODE, IKEMEN_PLUGIN_NAME);
  console.log(`[${agent.label}] Ikemen GO installed at ${binaryLocation}`);
  // A whole-settings write, so binaryLocation goes along.
  await setGameLauncherSettings(agent.url, AUTH_CODE, IKEMEN_PLUGIN_NAME, {
    binaryLocation,
    connectionArgs: { "direct-ip": { hostPort: IKEMEN_PORT, hostPreference: agent.hostPreference } },
  });
  return binaryLocation;
}

async function runPlayers([hostAgent, clientAgent]: Array<Agent>, urls: Record<string, string>): Promise<string> {
  const authServiceUrl = urls["auth-naive"];
  const titledRoomUrl = urls["titled-room"];
  const publicRelayServerUrl = urls["relay-room"];

  const rosterConfig = JSON.parse(readFileSync(ROSTER_LOCK_PATH, "utf-8")) as RosterLockV1Config;
  // One round, so a match is over quickly. Match settings live in the lock's
  // gameConfig (ikemen-go doesn't let a room set them), so this run
  // plays its own variant of ROSTER_LOCK_PATH - every party sees this same
  // edited lock, so they all agree on its hash. Single (one character each)
  // is the lock's character selection config (the engine's "Single" suggestion).
  rosterConfig.gameConfig = { ...rosterConfig.gameConfig, roundTime: -1, rounds: 1 };
  const gameConfig = {};

  console.log("Registering and logging in both simulated players...");
  const runId = Date.now();
  const [host, client] = await Promise.all([
    player.setupIdentity(authServiceUrl, `host-${runId}`, "Password1"),
    player.setupIdentity(authServiceUrl, `client-${runId}`, "Password1"),
  ]);

  console.log("Host creating room, client joining...");
  const roomId = await player.hostCreateRoom(titledRoomUrl, host, rosterConfig, gameConfig);
  await player.clientJoinRoom(titledRoomUrl, client, roomId);

  console.log("Both players making a selection and marking ready...");
  const [hostSelection, clientSelection] = await Promise.all([
    player.selectAndReady(titledRoomUrl, host, roomId, rosterConfig),
    player.selectAndReady(titledRoomUrl, client, roomId, rosterConfig),
  ]);

  console.log("Starting the match once both are ready...");
  const started = await player.startRoomWhenReady(titledRoomUrl, host, roomId, 2);
  console.log(`Relay room ready: ${started.relayUrl} / ${started.roomId}`);

  console.log("Each player's match-agent syncing selections and downloading the pieces...");
  const relay = { url: publicRelayServerUrl, roomId: started.roomId };
  const [hostSync, clientSync] = await Promise.all([
    player.relayAndDownload(host, relay, rosterConfig, hostSelection, AUTH_CODE, hostAgent.url),
    player.relayAndDownload(client, relay, rosterConfig, clientSelection, AUTH_CODE, clientAgent.url),
  ]);

  // Together: each start negotiates with the coordinator, which only answers
  // once both players have registered.
  console.log("Launching Ikemen GO for both players...");
  await Promise.all([
    player.launchIkemen(
      hostAgent.url, AUTH_CODE, host, "host", started.coordinator,
      hostSync.users, hostSync.downloadResult, rosterConfig, gameConfig, started.roomId,
    ),
    player.launchIkemen(
      clientAgent.url, AUTH_CODE, client, "client", started.coordinator,
      clientSync.users, clientSync.downloadResult, rosterConfig, gameConfig, started.roomId,
    ),
  ]);
  return started.roomId;
}

// Recorded properly means: each agent's game reported the same result, and
// the winner's agent added the win to its piece-selection-sort stats (both
// counted the game when their selection was set). A draw has no winner, so
// no win - that's reported, not failed.
async function checkResults(agents: Array<Agent>, relayRoomId: string){
  const games = await Promise.all(agents.map((agent) => waitForGameResult(agent.url, AUTH_CODE, relayRoomId, MATCH_TIMEOUT_MS)));
  const results = games.map((game) => JSON.stringify(game.result));
  for(const [i, agent] of agents.entries()) console.log(`[${agent.label}] game result: ${results[i]}`);
  if(results[0] !== results[1]) throw new Error("The two match-agents' games reported different results");

  // handleGameComplete runs right after the result is reported - give the
  // stats a moment to land.
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  const stats = await Promise.all(agents.map((agent) => readRecordedStats(agent.pluginFolder)));
  for(const [i, agent] of agents.entries()){
    console.log(`[${agent.label}] recorded stats: ${stats[i] ? `${stats[i]!.games} game(s), ${stats[i]!.wins} win(s)` : "none"}`);
    if(!stats[i] || stats[i]!.games === 0) throw new Error(`The ${agent.label}'s match-agent didn't record the game`);
  }
  const winners = (games[0].result?.value as { winners?: Array<string> } | undefined)?.winners ?? [];
  const wins = stats.reduce((total, s) => total + (s?.wins ?? 0), 0);
  if(winners.length === 0){
    console.log("The match was a draw - no win to record.");
  } else if(wins === 0){
    throw new Error(`The game reported winner(s) ${winners.join(", ")}, but no match-agent recorded a win`);
  }
  console.log("\nMatch result recorded by both match-agents.");
}
