import { Command, Option } from "commander";
import { startServicesCli, RelayVariant } from "@roster-lock/example-utils/integration";
import { runIntegration } from "./run";
import { STACK } from "./services";

const program = new Command();

program
  .name("mugen-integration")
  .description("Orchestration CLI for the mugen example - drives ikemen-go end-to-end through match-agent");

program
  .command("run")
  .description(
    "Full pipeline: the services, a match-agent per player (each installing its own plugins and Ikemen GO), " +
    "a one-round single match you play in two real Ikemen GO windows, then a check that both " +
    "match-agents recorded the result"
  )
  .option("--docker", "run the services through docker compose instead of as local processes")
  .addOption(new Option("--relay <variant>", "local mode's relay").choices(["single-host", "cloudflare"]))
  .action(async (options: { docker?: boolean, relay?: RelayVariant })=>{
    await runIntegration({ mode: options.docker ? "docker" : "local", relay: options.relay });
  });

program
  .command("start-services")
  .description("Start the services and register titled-room with the relay, until Ctrl+C (--docker, --relay, --quiet; see --help)")
  .helpOption(false)
  .allowUnknownOption()
  .allowExcessArguments()
  .action(async (_options: unknown, command: Command)=>{
    await startServicesCli(STACK, command.args);
  });

// pnpm passes a separating "--" through (`pnpm start -- --docker`).
program.parseAsync(process.argv.filter((arg) => arg !== "--"));
