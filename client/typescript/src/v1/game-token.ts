import { GameTokenSelf } from "@roster-lock/types";
import { ROSTERLOCK_MATCH_AGENT_URL } from "../constants/match-agent";
import { runFetch } from "../utils/fetch";

// Games reach match-agent with a game token the player created on
// match-agent-client's Game Tokens page - never the auth code. A token only
// reaches the piece/sync routes, for one engine, and either one website
// (its Origin) or native games only.
//
// Checks the token and returns what it's for. Throws HTTPError when it isn't
// usable: 401 = unknown/revoked/expired, 403 = wrong website (or a
// native-only token used from a website), 429 = rate limited.
export async function getGameTokenInfo(
  gameToken: string,
  matchAgentUrl: string | URL = ROSTERLOCK_MATCH_AGENT_URL,
): Promise<GameTokenSelf> {
  const response = await runFetch(gameToken, new URL("/v1/game-token/self", matchAgentUrl));
  return await response.json() as GameTokenSelf;
}
