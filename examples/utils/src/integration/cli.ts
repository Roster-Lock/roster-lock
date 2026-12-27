import { parseArgs } from "node:util";
import { launchServices, StackDefinition, RelayVariant } from "./services";

const USAGE = `Usage: pnpm start-services [--docker] [--relay single-host|cloudflare] [--quiet]

Starts the example's services, registers the matchmaker, and keeps them
running until Ctrl+C (twice to skip the graceful shutdown).

  --docker   run them through docker compose instead of as local processes
  --relay    local mode's relay: single-host (default) or cloudflare (wrangler
             dev; docker mode always runs this one)
  --quiet    don't print the services' output`;

/** The `start-services` script: starts the stack, prints its URLs, stops it on Ctrl+C. */
export async function startServicesCli(stack: StackDefinition, argv = process.argv.slice(2)){
  let values;
  try {
    ({ values } = parseArgs({
      args: argv.filter((arg) => arg !== "--"),
      options: {
        docker: { type: "boolean" },
        relay: { type: "string" },
        quiet: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    }));
  } catch(error){
    console.error(`${(error as Error).message}\n\n${USAGE}`);
    process.exit(1);
  }
  if(values.help){
    console.log(USAGE);
    return;
  }
  if(values.relay !== undefined && values.relay !== "single-host" && values.relay !== "cloudflare"){
    console.error(`--relay must be single-host or cloudflare, got "${values.relay}"\n\n${USAGE}`);
    process.exit(1);
  }

  const launch = launchServices(stack, {
    mode: values.docker ? "docker" : "local",
    relay: values.relay as RelayVariant | undefined,
    quiet: values.quiet,
  });

  // One Ctrl+C can arrive twice - from the terminal to the whole process
  // group, and relayed by a parent (tsx, pnpm) - so signals within a second
  // of the first count as one.
  let signals = 0;
  let firstSignalAt = 0;
  const onSignal = () => {
    if(signals === 1 && Date.now() - firstSignalAt < 1_000) return;
    if(signals === 0) firstSignalAt = Date.now();
    signals++;
    if(signals === 1){
      console.log("\nStopping the services... (Ctrl+C again to force)");
      launch.stop().then(() => process.exit(0), () => process.exit(1));
    } else {
      console.log("\nKilling the services...");
      launch.kill().finally(() => process.exit(130));
    }
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  // Its terminal closing.
  process.on("SIGHUP", onSignal);

  let services;
  try {
    services = await launch.started;
  } catch(error){
    if(signals > 0) return; // stopping already
    console.error(`\nStarting the services failed: ${(error as Error).message ?? error}`);
    process.exit(1);
  }

  console.log(`\n${stack.name} services are up (${services.mode}${services.mode === "local" ? `, ${services.relay} relay` : ""}):`);
  const width = Math.max(...Object.keys(services.urls).map((name) => name.length));
  for(const [name, url] of Object.entries(services.urls)) console.log(`  ${name.padEnd(width)}  ${url}`);
  console.log("\nCtrl+C to stop.");

  services.exited.then(({ service, code }) => {
    if(signals > 0) return;
    console.error(`\n${service} stopped on its own (exit code ${code}) - stopping the rest.`);
    launch.stop().finally(() => process.exit(1));
  });
}
