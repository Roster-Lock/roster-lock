// pnpm services: runs the example's services until Ctrl+C.
import { startServices } from "./services.js";

const services = await startServices({ quiet: false });
console.log("\nServices are up:");
for (const [name, url] of Object.entries(services.urls)) console.log(`  ${name.padEnd(12)} ${url}`);
console.log("\nCtrl+C to stop.");
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => { services.stop().then(() => process.exit(0)); });
}
