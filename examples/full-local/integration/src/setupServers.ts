import { runToCompletion, ProcessGroup } from "./lib/process-utils";
import { ENV_VARS_DIR, FULL_LOCAL_DIR } from "./constants";
import { loadEnvVars, requireEnv } from "./lib/env";

export type ServerSetupConfig = {
  publicRelayServerUrl: string,
  publicMatchmakerUrl: string,
  initialAdminUsername: string,
  initialAdminPassword: string,
};

export async function runServers(){
  const envVars = loadEnvVars(ENV_VARS_DIR);
  const processes = new ProcessGroup();
  processes.registerCleanupOnSignals(dockerComposeDown);

  const serversConfig = {
    publicRelayServerUrl: envVars.PUBLIC_RELAY_SERVER_URL,
    publicMatchmakerUrl: envVars.PUBLIC_MATCHMAKER_URL,
    initialAdminUsername: envVars.INITIAL_ADMIN_USERNAME,
    initialAdminPassword: envVars.INITIAL_ADMIN_PASSWORD,
  }
  try {
    await dockerComposeUp();
    await setupServers(serversConfig);
    console.log("Servers are up and registered. Press Ctrl+C to stop.");
    await keepAliveUntilSignal();
  } catch(err){
    console.error("Server setup failed:", err);
    await processes.cleanup(dockerComposeDown);
    throw err;
  }
}

/**
 * Blocks forever so the process doesn't exit as soon as setup finishes -
 * process.on("SIGINT"/"SIGTERM") listeners alone don't keep Node's event
 * loop alive. The registerCleanupOnSignals() handlers above are what
 * actually tear things down and call process.exit() once a signal arrives.
 */
function keepAliveUntilSignal(): Promise<never> {
  return new Promise(()=>{
    setInterval(()=>{}, 1 << 30);
  });
}

export async function dockerComposeUp(){
  console.log("Starting docker compose services (download-provider, relay-room, match-maker, game-coordinator)...");
  // --build: without it, compose reuses whatever images were built last, so
  // runs silently test stale service code (a matchmaker crash and a webhook
  // schema mismatch both hid that way). Unchanged images rebuild from cache.
  const composeExit = await runToCompletion(
    "docker-compose", "docker", ["compose", "up", "-d", "--build", "--wait"], { cwd: FULL_LOCAL_DIR }
  );
  if(composeExit !== 0) throw new Error("docker compose up failed");
}

export function dockerComposeDown(){
  console.log("Stopping docker compose services (download-provider, relay-room, match-maker, game-coordinator)...");
  return runToCompletion("docker-compose", "docker", ["compose", "down"], { cwd: FULL_LOCAL_DIR });
}


export async function setupServers(config: ServerSetupConfig){
  const { token: jwt } = await loginIntoRelayRoom(config, {
    username: config.initialAdminUsername,
    password: config.initialAdminPassword,
  });

  const { publicKey } = await getMatchMakerPublicKey(config);
  await ensureMatchMakerRegistered(config, jwt, { name: "Simple Battle Matchmaking", publicKey });
  // The game coordinator needs no registration: the matchmaker names it
  // (webhook URLs + shared secret) in each signed create-room call.
}

async function loginIntoRelayRoom(config: ServerSetupConfig, body: { username: string, password: string }){
  const response = await fetch(`${config.publicRelayServerUrl}/api/v1/admin/login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  })

  const json = await response.json();
  if(!response.ok) throw new ErrorWithDetails("Failed to Login", json);
  return json as {
    token: string,
    passwordExpired: boolean,
  }
}

async function getMatchMakerPublicKey(config: ServerSetupConfig){
  const response = await fetch(`${config.publicMatchmakerUrl}/public-key`);
  const json = await response.json();
  if(!response.ok) throw new ErrorWithDetails("Failed to get public key", json);
  return json as { publicKey: string };
}

// matchmakers.name is UNIQUE in the relay's schema, and this always registers
// under the same fixed name - so a second run against a relay-room that
// wasn't cleanly torn down (docker compose down; relay-room keeps its SQLite
// data across a plain stop/start since it's not backed by a volume) would
// otherwise hit a constraint violation. Reuse the existing registration
// instead of re-inserting.
async function ensureMatchMakerRegistered(config: ServerSetupConfig, jwt: string, body: { name: string, publicKey: string }){
  const existing = (await listMatchMakers(config, jwt)).find(m => m.name === body.name);
  if(existing){
    if(existing.public_key !== body.publicKey){
      throw new ErrorWithDetails(
        `Matchmaker "${body.name}" is already registered with a different public key - ` +
        `if the matchmaker's keys were regenerated, run "docker compose down" first to clear the relay's old registration`,
        { existingId: existing.id }
      );
    }
    return existing;
  }
  return addMatchMakerToRelay(config, jwt, body);
}

async function listMatchMakers(config: ServerSetupConfig, jwt: string){
  const response = await fetch(`${config.publicRelayServerUrl}/api/v1/matchmaker`, {
    headers: { "Authorization": `Bearer ${jwt}` },
  })
  const json = await response.json();
  if(!response.ok) throw new ErrorWithDetails("Failed to list matchmakers", json);
  return json as Array<{ id: string, name: string, public_key: string }>;
}

async function addMatchMakerToRelay(config: ServerSetupConfig, jwt: string, body: { name: string, publicKey: string }){
  const response = await fetch(`${config.publicRelayServerUrl}/api/v1/matchmaker`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${jwt}`,
    },
    body: JSON.stringify(body),
  })
  const json = await response.json();
  if(!response.ok) throw new ErrorWithDetails("Failed to add matchmaker to relay", json);
  return json as { id: string, name: string, publicKey: string };
}

class ErrorWithDetails {
  constructor(public message: string, public details: any){}
}
