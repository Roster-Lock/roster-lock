import * as fs from "fs";
import * as crypto from "crypto";
import { RosterLockV1Config } from "@roster-lock/types";
import { generateKeyPair, getGameTokenInfo, HTTPError } from "@roster-lock/ts-client";
import { runSteps } from "./steps";
import { createProgram, HeadlessOptions } from "./options";

async function run(options: HeadlessOptions) {
  const { configPath } = options;

  let rosterConfig: RosterLockV1Config;
  try {
    const raw = fs.readFileSync(configPath, "utf-8");
    rosterConfig = JSON.parse(raw) as RosterLockV1Config;
  } catch (err) {
    console.error(`Failed to load roster config from ${configPath}:`, err);
    process.exit(1);
  }

  await checkGameToken(options, rosterConfig.engine.name);

  const machineId = options.userId ?? crypto.randomUUID();
  const displayName = options.displayName ?? `Player-${machineId.slice(0, 8)}`;
  const keys = await generateKeyPair();

  // This example harness runs one local player per machine - the matchmaker
  // assumes playerCount: 1 for every machine, and no example client here
  // yet drives a multi-controller UI.
  const user = { machineId, displayName, keys };

  console.log(`Starting headless game as "${displayName}" (${machineId})`);
  console.log(`Using roster config from: ${configPath}`);
  console.log(`Using match agent at: ${options.matchAgentUrl}`);

  try {
    const result = await runSteps(user, rosterConfig, options);
    console.log("Game finished successfully.");
    // Marker line an orchestrator (e.g. integration/src/run-game.ts) can grep out of this
    // process's stdout to cross-check winners/turnCount/randomSeed against other players.
    console.log("GAME_RESULT " + JSON.stringify(result));
  } catch (err) {
    console.error("Game failed:", err);
    process.exit(1);
  }
}

// Fails fast with what to create, rather than a 401/403 on the first piece
// request deep inside the steps.
async function checkGameToken(options: HeadlessOptions, engineName: string) {
  const howToCreate =
    `Create one on match-agent's Game Tokens page with engine "${engineName}" and no website.`;
  try {
    const info = await getGameTokenInfo(options.gameToken, options.matchAgentUrl);
    if (info.engine !== engineName) {
      console.error(`This game token is for engine "${info.engine}", but the roster config's engine is "${engineName}". ${howToCreate}`);
      process.exit(1);
    }
  } catch (err) {
    if (err instanceof HTTPError && (err.response.status === 401 || err.response.status === 403)) {
      console.error(`The match agent rejected the game token (${err.response.status}). ${howToCreate}`);
    } else {
      console.error(`Couldn't check the game token with the match agent at ${options.matchAgentUrl}:`, err);
    }
    process.exit(1);
  }
}

createProgram(run).parseAsync(process.argv);
