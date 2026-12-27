// pnpm start-services [--docker] [--relay cloudflare]: runs the example's
// services until Ctrl+C.
import { startServicesCli } from "@roster-lock/example-utils/integration";
import { STACK } from "./services.js";

await startServicesCli(STACK);
