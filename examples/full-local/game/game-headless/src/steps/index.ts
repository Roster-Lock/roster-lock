import { RosterLockV1Config } from "@roster-lock/types";
import { makeSelect } from "./0-select";
import { joinMatch } from "./1-matchmaking";
import { relayAndDownload } from "./2-relay-download";
import { runGame } from "./3-game";
import { CurrentUser } from "./types";
import { HeadlessOptions } from "../options";

export async function runSteps(
  user: CurrentUser,
  rosterConfig: RosterLockV1Config,
  options: HeadlessOptions,
){
  const selection = await makeSelect(rosterConfig);
  const match = await joinMatch(user, rosterConfig, options.matchmakerUrl);
  const { users, gameResult } = await relayAndDownload(
    {
      version: 1,
      relay: {
        url: options.relayUrl,
        roomId: match.roomId,
      },
      machine: user,
      rosterConfig,
      playerSelections: { 0: selection },
    },
    options.matchAgentAuth,
    options.matchAgentUrl,
  );
  return runGame(user, match, users, gameResult, {
    rosterConfig,
    matchAgentAuth: options.matchAgentAuth,
    matchAgentUrl: options.matchAgentUrl,
  }, options.gameServer);
}
