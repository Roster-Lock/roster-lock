// Thin wrappers around match-agent's own /v1/game-launcher/* control routes
// (see core/match-agent/src/handle-room/version-1/game-launcher/). Kept
// local rather than added to @roster-lock/ts-client - per plan, ordinary
// games are expected to do their own matchmaking/game-running internally
// and never see these routes; this integration script is itself acting as
// a (headless) match-agent client, mirroring
// core/match-agent/client/src/api/matchAgent.ts's browser equivalent.

// Response shapes are match-agent's own (see @roster-lock/types' match-agent
// admin types), so these wrappers can't drift from what the routes return.
import { GameLauncherLocalSettings, GameProcessSummary } from "@roster-lock/types";
export type { GameLauncherLocalSettings, GameProcessSummary };

async function matchAgentFetch(
  matchAgentUrl: string, authCode: string, path: string, init: RequestInit = {}
): Promise<Response> {
  const url = new URL(path, matchAgentUrl);
  const res = await fetch(url, {
    ...init,
    headers: { ...(init.headers || {}), Authorization: `Bearer ${authCode}` },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(body.error || `Match agent request to ${path} failed (${res.status})`);
  }
  return res;
}

export async function installGameLauncherPlugin(
  matchAgentUrl: string, authCode: string, pluginName: string
): Promise<void> {
  await matchAgentFetch(matchAgentUrl, authCode, `/v1/game-launcher/${encodeURIComponent(pluginName)}/install`, {
    method: "POST",
  });
}

export async function setGameLauncherSettings(
  matchAgentUrl: string, authCode: string, pluginName: string, settings: GameLauncherLocalSettings
): Promise<void> {
  await matchAgentFetch(matchAgentUrl, authCode, `/v1/game-launcher/${encodeURIComponent(pluginName)}/settings`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(settings),
  });
}

export async function startGameLauncher(
  matchAgentUrl: string, authCode: string, pluginName: string, body: unknown
): Promise<{ handleId: string }> {
  const res = await matchAgentFetch(matchAgentUrl, authCode, `/v1/game-launcher/${encodeURIComponent(pluginName)}/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

export async function getGameProcessStatus(
  matchAgentUrl: string, authCode: string, pluginName: string, handleId: string
): Promise<{ exited: false | { code: number } }> {
  const res = await matchAgentFetch(
    matchAgentUrl, authCode,
    `/v1/game-launcher/${encodeURIComponent(pluginName)}/process/${encodeURIComponent(handleId)}`
  );
  return res.json();
}

// Has the plugin download and install its own binary (getBinary) into
// match-agent's data folder for it, and makes that the active binaryLocation.
export async function installGameLauncherBinary(
  matchAgentUrl: string, authCode: string, pluginName: string
): Promise<{ binaryLocation: string }> {
  const res = await matchAgentFetch(matchAgentUrl, authCode, `/v1/game-launcher/${encodeURIComponent(pluginName)}/update`, {
    method: "POST",
  });
  return res.json();
}


// Every game this match-agent has started, with whatever result each reported.
export async function listGameProcesses(matchAgentUrl: string, authCode: string): Promise<Array<GameProcessSummary>> {
  const res = await matchAgentFetch(matchAgentUrl, authCode, "/v1/game-launcher/processes");
  return res.json();
}

export async function stopGameProcess(
  matchAgentUrl: string, authCode: string, pluginName: string, handleId: string
): Promise<void> {
  await matchAgentFetch(
    matchAgentUrl, authCode,
    `/v1/game-launcher/${encodeURIComponent(pluginName)}/process/${encodeURIComponent(handleId)}/stop`,
    { method: "POST" }
  );
}

// Game launchers start games detached so a match outlives its match-agent
// (see ikemen-go's startGame) - so killing the agent doesn't close them.
// Asks the agent to stop every game it started that's still running.
export async function stopAllGameProcesses(matchAgentUrl: string, authCode: string): Promise<void> {
  const running = (await listGameProcesses(matchAgentUrl, authCode)).filter((p) => p.exited === false);
  await Promise.all(running.map((p) => stopGameProcess(matchAgentUrl, authCode, p.pluginName, p.handleId)));
}
