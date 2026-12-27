/**
 * Fast-iteration script for debugging a match: expects the services already
 * running (`pnpm start-services` in another terminal - see run.ts for the
 * full from-scratch orchestration). This just builds+starts match-agent and
 * N game-headless players against them, so you don't pay the services'
 * startup on every debugging iteration.
 *
 * Usage: tsx src/run-game.ts [numPlayers]
 */
import * as os from "os";
import * as path from "path";
import { readFile } from "fs/promises";
import { ChildProcess } from "child_process";
import {
  ProcessGroup, runToCompletion, waitForExit, waitForHttpOk, assertServicesUp,
} from "@roster-lock/example-utils/integration";
import { STACK, playerUrls } from "./services";

import { REPO_ROOT, FULL_LOCAL_DIR } from "./constants";

type GameResult = {
  winners: Array<string>,
  turnCount: number,
  randomSeed: Record<string, string>,
};

const ROSTER_LOCK_CONFIG_PATH = path.join(FULL_LOCAL_DIR, "simple-game.roster-lock.json");

const MATCH_AGENT_CONFIG = {
  port: String(58732),
  authCode: "abc123"
};

/** Builds+starts match-agent and numPlayers game-headless instances against already-running services. */
export async function runGame(numPlayers: number){
  const processes = new ProcessGroup();
  processes.registerCleanupOnSignals();

  try {
    const urls = await assertServicesUp(STACK);

    const piecesFolder = processes.mkTempDir(path.join(os.tmpdir(), "roster-lock-pieces-"));
    await startMatchAgent(processes, { ...MATCH_AGENT_CONFIG, folder: piecesFolder });
    await buildGameHeadless();

    await runPlayers(processes, numPlayers, MATCH_AGENT_CONFIG, playerUrls(urls));

    await processes.cleanup();
  } catch(err){
    console.error("Run failed:", err);
    await processes.cleanup();
    throw err;
  }
}

// What simple-game.roster-lock.json needs match-agent to have: its selection
// script is JavaScript (untrusted ts/js), its pieces are .tar files served
// over http by the download provider, and a piece-selection-sort plugin gets
// the post-match bookkeeping (handleFullSelection/handleGameComplete).
const REQUIRED_PLUGINS = [
  "plugins/untrusted/script/ts", "plugins/untrusted/config/json",
  "plugins/download/protocol/http", "plugins/download/archive/tar",
  "plugins/piece-selection-sort/highest-winrate-locally",
];

// Sequential: installs write to match-agent's one plugin manifest and
// node_modules, and concurrent installs corrupt each other's package.json.
async function installRequiredPlugins({ port, authCode }: { port: string, authCode: string }){
  console.log("Installing the plugins the roster needs into match-agent...");
  for(const pluginPath of REQUIRED_PLUGINS){
    const res = await fetch(
      `http://localhost:${port}/v1/game-launcher/${encodeURIComponent(path.join(REPO_ROOT, pluginPath))}/install`,
      { method: "POST", headers: { Authorization: `Bearer ${authCode}` } },
    );
    if(!res.ok) throw new Error(`Installing ${pluginPath} failed (${res.status}): ${await res.text()}`);
  }
}

// Starts match-agent with its own temporary plugin folder - not its default
// (~/roster-lock/plugins), so a run neither depends on nor changes whatever
// a developer's real match-agent has installed - and installs the plugins
// the roster needs into it.
export async function startMatchAgent(
  processes: ProcessGroup, { port, authCode, folder }: { port: string, authCode: string, folder: string }
){
  const pluginFolder = processes.mkTempDir(path.join(os.tmpdir(), "roster-lock-plugins-"));
  // "<pkg>..." builds its workspace dependencies too - each resolves to its
  // dist/, so building only the top package can run stale dependency code.
  console.log("Building match-agent...");
  const matchAgentUrl = `http://localhost:${port}`;
  const matchAgentBuildExit = await runToCompletion(
    "build", "pnpm", ["--filter", "@roster-lock/match-agent...", "run", "build"], { cwd: REPO_ROOT }
  );
  if(matchAgentBuildExit !== 0) throw new Error("Failed to build match-agent");

  console.log(`Starting match-agent on port ${matchAgentUrl}...`);
  processes.spawnBackground(
    "match-agent", process.execPath,
    [
      path.join(REPO_ROOT, "core/match-agent/dist/index.js"),
      "listen",
      "--port", port,
      "--auth-code", authCode,
      "--piece-folder", folder,
      "--plugin-folder", pluginFolder,
      // installRequiredPlugins() below installs exactly what the roster
      // needs from this repo - syncing to the remote manifest and
      // downloading game-launcher binaries (ikemen-go) first is slow and
      // delays listen() past waitForHttpOk's timeout.
      "--no-plugin-sync",
      "--no-binary-sync",
    ]
  );
  await waitForHttpOk(matchAgentUrl, 15_000);
  console.log("match-agent is up.");
  await installRequiredPlugins({ port, authCode });
}

// Players are games, so they get a game token - piece/sync routes for the
// roster's engine only - never the auth code. Created through the admin route
// (with the auth code) the same way match-agent-client's Game Tokens page
// does. No origin: game-headless is a native client (no Origin header).
async function createPlayerGameToken({ port, authCode }: { port: string, authCode: string }): Promise<string> {
  const rosterConfig = JSON.parse(await readFile(ROSTER_LOCK_CONFIG_PATH, "utf8"));
  const res = await fetch(`http://localhost:${port}/admin/game-tokens`, {
    method: "POST",
    headers: { Authorization: `Bearer ${authCode}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "full-local integration players", engine: rosterConfig.engine.name }),
  });
  if(!res.ok) throw new Error(`Creating a game token failed (${res.status}): ${await res.text()}`);
  const { token } = await res.json() as { token: string };
  return token;
}

// Separate from runPlayers so run.ts can build before the services start: it
// rebuilds workspace packages they load (and wrangler dev reloads on that).
export async function buildGameHeadless(){
  console.log("Building game-headless...");
  const gameHeadlessBuildExit = await runToCompletion(
    "build", "pnpm", ["--filter", "@roster-lock/headless-game-example...", "run", "build"], { cwd: REPO_ROOT }
  );
  if(gameHeadlessBuildExit !== 0) throw new Error("Failed to build game-headless");
}

/** Runs numPlayers game-headless instances (built by buildGameHeadless) to the end of their matches. */
export async function runPlayers(
  processes: ProcessGroup,
  numPlayers: number,
  matchAgentConfig: { port: string, authCode: string },
  urls: { matchmaker: string, relayRoom: string, gameCoordinator: string }
){
  const gameToken = await createPlayerGameToken(matchAgentConfig);

  console.log(`Starting ${numPlayers} game-headless instances...`);
  const gameHeadlessEntry = path.join(FULL_LOCAL_DIR, "game/game-headless/dist/index.js");
  const gameServerWsUrl = urls.gameCoordinator.replace(/^http/, "ws") + "/signaling";

  const playerProcesses = [];
  const resultPromises: Array<Promise<GameResult>> = [];
  for(let i = 1; i <= numPlayers; i++){
    const child = processes.spawnBackground(`player-${i}`, process.execPath, [gameHeadlessEntry], {
      env: {
        PUBLIC_RELAY_SERVER_URL: urls.relayRoom,
        PUBLIC_MATCHMAKER_URL: urls.matchmaker,
        GAME_SERVER: gameServerWsUrl,
        MATCH_AGENT_GAME_TOKEN: gameToken,
        MATCH_AGENT_URL: `http://localhost:${matchAgentConfig.port}`,
        MATCH_LOCK_CONFIG_PATH: ROSTER_LOCK_CONFIG_PATH,
        DISPLAY_NAME: `Player-${i}`,
      },
    });
    playerProcesses.push(child);
    resultPromises.push(captureGameResult(child));
  }

  const exitCodes = await Promise.all(playerProcesses.map(waitForExit));
  if(exitCodes.some(code => code !== 0)){
    throw new Error(`One or more game-headless instances failed (exit codes: ${exitCodes.join(", ")})`);
  }
  console.log("All game-headless instances finished successfully.");

  const results = await Promise.all(resultPromises);
  assertResultsAgree(results);
}

/**
 * Scrapes the `GAME_RESULT <json>` marker line (see game-headless/src/index.ts) out of a
 * player's stdout. Runs alongside spawnBackground's own listener on the same stream -
 * multiple "data" listeners on a Node stream is fine, this doesn't steal the log output.
 */
function captureGameResult(child: ChildProcess): Promise<GameResult> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    let resolved = false;
    child.stdout?.on("data", (data: Buffer) => {
      buffer += data.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for(const line of lines){
        const match = line.match(/^GAME_RESULT (.+)$/);
        if(match){
          resolved = true;
          try {
            resolve(JSON.parse(match[1]));
          } catch(err){
            reject(new Error(`Failed to parse GAME_RESULT line as JSON: ${match[1]}`, { cause: err }));
          }
        }
      }
    });
    child.on("exit", (code) => {
      if(!resolved) reject(new Error(`Process exited (code ${code}) without printing a GAME_RESULT line`));
    });
  });
}

/**
 * Each player runs its own independent local simulation, synced only over WebRTC moves and
 * a commit-reveal random seed - so agreement here is the real end-to-end proof that the
 * simulations actually stayed in lockstep, not just that every process exited 0.
 *
 * The matchmaker pairs players two at a time, so more than two players play more than one
 * match - results are grouped by match first (a result's randomSeed has one entry per player
 * in its match), and each match is checked on its own.
 */
function assertResultsAgree(results: Array<GameResult>){
  if(results.length === 0) throw new Error("No player results to compare");
  const canonical = (result: GameResult) => JSON.stringify({
    winners: [...result.winners].sort(),
    turnCount: result.turnCount,
    randomSeed: Object.fromEntries(Object.entries(result.randomSeed).sort()),
  });

  const matches = new Map<string, Array<{ player: number, result: GameResult }>>();
  for(const [i, result] of results.entries()){
    const matchKey = Object.keys(result.randomSeed).sort().join(",");
    matches.set(matchKey, [...(matches.get(matchKey) ?? []), { player: i + 1, result }]);
  }

  for(const players of matches.values()){
    const [first, ...rest] = players;
    // A match the others in it didn't report on can't be cross-checked.
    const expected = Object.keys(first.result.randomSeed).length;
    if(players.length !== expected){
      throw new Error(
        `Player ${first.player}'s match had ${expected} players, but ${players.length} reported it ` +
        `(players ${players.map((p) => p.player).join(", ")})`
      );
    }
    for(const { player, result } of rest){
      if(canonical(result) !== canonical(first.result)){
        throw new Error(
          `Player ${player} disagrees with player ${first.player} on their match's outcome:\n` +
          `  player ${first.player}: ${canonical(first.result)}\n` +
          `  player ${player}: ${canonical(result)}`
        );
      }
    }
    console.log(
      `Sanity check passed: players ${players.map((p) => p.player).join(", ")} agree on winners ` +
      `(${first.result.winners.join(", ")}), turnCount (${first.result.turnCount}), and random seed.`
    );
  }
}