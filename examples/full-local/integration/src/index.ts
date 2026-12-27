import { Command, Option } from "commander";
import { startServicesCli, RelayVariant } from "@roster-lock/example-utils/integration";
import { runIntegration } from "./run";
import { runGame } from "./run-game";
import { STACK } from "./services";

const program = new Command();

program
  .name("full-local")
  .description("Orchestration CLI for the full-local example");

program
  .command("run")
  .description("Full pipeline: the services, match-agent, N game-headless players, teardown")
  .argument("[numPlayers]", "number of players", "2")
  .option("--docker", "run the services through docker compose instead of as local processes")
  .addOption(new Option("--relay <variant>", "local mode's relay").choices(["single-host", "cloudflare"]))
  .action(async (numPlayersArg: string, options: { docker?: boolean, relay?: RelayVariant })=>{
    await runIntegration(Number(numPlayersArg) || 2, { mode: options.docker ? "docker" : "local", relay: options.relay });
  });

program
  .command("run-game")
  .description(
    "Fast-iteration: expects the services already running (pnpm start-services); " +
    "just builds+starts match-agent and N game-headless players"
  )
  .argument("[numPlayers]", "number of players", "2")
  .action(async (numPlayersArg: string)=>{
    await runGame(Number(numPlayersArg) || 2);
  });

program
  .command("start-services")
  .description("Start the services and register the matchmaker, until Ctrl+C (--docker, --relay, --quiet; see --help)")
  .helpOption(false)
  .allowUnknownOption()
  .allowExcessArguments()
  .action(async (_options: unknown, command: Command)=>{
    await startServicesCli(STACK, command.args);
  });

// pnpm passes a separating "--" through (`pnpm start -- --docker`).
program.parseAsync(process.argv.filter((arg) => arg !== "--"));
