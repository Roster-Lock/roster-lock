import * as path from "path";
import { Command, Option, InvalidArgumentError } from "commander";
import { ENGINE_NAME } from "@roster-lock/example-game-engine";

// Defaults match the full-local example's docker-compose ports
// (services/env-vars/internal-urls.env) and match-agent's own default
// --port, same as game-pwa's DEFAULT_MATCH_AGENT_CONNECTION.
const DEFAULT_MATCH_AGENT_PORT = 58732;
const DEFAULTS = {
  relayUrl: "http://localhost:7343",
  matchmakerUrl: "http://localhost:7344",
  gameServer: "ws://localhost:7345/signaling",
};

export type HeadlessOptions = {
  configPath: string,
  matchAgentUrl: string,
  gameToken: string,
  relayUrl: string,
  matchmakerUrl: string,
  gameServer: URL,
  userId?: string,
  displayName?: string,
};

type RawOptions = {
  config: string,
  matchAgentUrl?: string,
  matchAgentPort?: number,
  gameToken: string,
  relayUrl: string,
  matchmakerUrl: string,
  gameServer: URL,
  userId?: string,
  displayName?: string,
};

function parsePort(value: string): number {
  const port = Number(value);
  if(!Number.isInteger(port) || port < 1 || port > 65535){
    throw new InvalidArgumentError("Expecting a port between 1 and 65535.");
  }
  return port;
}

function parseHttpUrl(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new InvalidArgumentError("Expecting a URL."); }
  if(url.protocol !== "http:" && url.protocol !== "https:"){
    throw new InvalidArgumentError("Expecting an http(s) URL.");
  }
  return value;
}

function parseWsUrl(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new InvalidArgumentError("Expecting a URL."); }
  if(url.protocol !== "ws:" && url.protocol !== "wss:"){
    throw new InvalidArgumentError("Expecting a websocket (ws/wss) URL.");
  }
  return url;
}

// Every option also reads the env var it replaced, so existing callers
// (integration/src/run-game.ts) keep working unchanged; a CLI flag wins over
// its env var.
export function createProgram(onRun: (options: HeadlessOptions) => Promise<void>){
  return new Command()
    .name("game-headless")
    .description("Plays one full match of the example game without a UI: select, matchmake, download, play")
    .addOption(
      new Option("-c, --config <path>", "roster-lock config to play with")
        .env("MATCH_LOCK_CONFIG_PATH")
        .default(path.resolve(__dirname, "../../match-lock-config.json"))
    )
    .addOption(
      new Option("-p, --match-agent-port <port>", `port of a match agent on localhost (default ${DEFAULT_MATCH_AGENT_PORT})`)
        .env("MATCH_AGENT_PORT")
        .argParser(parsePort)
        .conflicts("matchAgentUrl")
    )
    .addOption(
      new Option("--match-agent-url <url>", "full URL of the match agent, for one that isn't on localhost")
        .env("MATCH_AGENT_URL")
        .argParser(parseHttpUrl)
    )
    .addOption(
      new Option("-a, --game-token <token>", `a game token from match-agent's Game Tokens page, for the roster config's engine ("${ENGINE_NAME}" for the bundled config) with no website`)
        .env("MATCH_AGENT_GAME_TOKEN")
        .makeOptionMandatory()
    )
    .addOption(
      new Option("--relay-url <url>", "relay server URL")
        .env("PUBLIC_RELAY_SERVER_URL")
        .argParser(parseHttpUrl)
        .default(DEFAULTS.relayUrl)
    )
    .addOption(
      new Option("--matchmaker-url <url>", "matchmaking server URL")
        .env("PUBLIC_MATCHMAKER_URL")
        .argParser(parseHttpUrl)
        .default(DEFAULTS.matchmakerUrl)
    )
    .addOption(
      new Option("--game-server <url>", "game coordinator's ws(s) signaling URL")
        .env("GAME_SERVER")
        .argParser(parseWsUrl)
        .default(new URL(DEFAULTS.gameServer), DEFAULTS.gameServer)
    )
    .addOption(new Option("--user-id <id>", "machine id (default: a random UUID)").env("USER_ID"))
    .addOption(new Option("--display-name <name>", "display name (default: Player-<id prefix>)").env("DISPLAY_NAME"))
    .action(async (raw: RawOptions) => {
      await onRun({
        configPath: raw.config,
        matchAgentUrl: raw.matchAgentUrl
          ?? `http://localhost:${raw.matchAgentPort ?? DEFAULT_MATCH_AGENT_PORT}`,
        gameToken: raw.gameToken,
        relayUrl: raw.relayUrl,
        matchmakerUrl: raw.matchmakerUrl,
        gameServer: raw.gameServer,
        userId: raw.userId,
        displayName: raw.displayName,
      });
    });
}
