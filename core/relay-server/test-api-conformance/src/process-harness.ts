import { spawn, ChildProcess } from "child_process";
import { createServer } from "net";
import { RelayHarness, RelayHarnessConfig } from "./harness.js";

export type ProcessHarnessOptions = {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  // Run before the process is spawned (e.g. applying a schema migration to
  // a fresh local DB). Optional since not every implementation needs one.
  beforeSpawn?: () => Promise<void>;
  // Run after the process has exited (e.g. removing a temp persistence
  // dir created for beforeSpawn). Optional, same as beforeSpawn.
  afterStop?: () => Promise<void>;
  // Path polled (as a plain GET) until it responds at all - any HTTP
  // response, even a 404, proves the process is up and routing requests.
  readyPath?: string;
  timeoutMs?: number;
};

// Every relay-server implementation so far (and the redis/postgres-backed
// one that prompted this suite) is "a process that listens on a port and
// speaks the relay HTTP/WS protocol" - so the process-management part of a
// RelayHarness is identical across all of them. Adapters just describe how
// to spawn *their* process; this handles picking a port, spawning it,
// waiting for it to come up, and tearing it down.
export function createProcessHarness(
  build: (port: number, config: RelayHarnessConfig) => ProcessHarnessOptions,
): RelayHarness {
  let child: ChildProcess | null = null;
  let afterStop: (() => Promise<void>) | undefined;

  async function stop() {
    const current = child;
    child = null;
    if (current) await stopProcessGroup(current);
    await afterStop?.();
  }

  return {
    async start(config: RelayHarnessConfig) {
      const port = await getFreePort();
      const options = build(port, config);
      afterStop = options.afterStop;

      await options.beforeSpawn?.();

      // Its own process group: the command is usually a launcher (npx, tsx,
      // wrangler) whose real server is a grandchild, and signalling only the
      // launcher leaves that server running after the tests.
      child = spawn(options.command, options.args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });

      let output = "";
      child.stdout?.on("data", (chunk) => { output += chunk.toString(); });
      child.stderr?.on("data", (chunk) => { output += chunk.toString(); });
      child.on("error", (err) => { output += `\n[spawn error] ${err.message}`; });

      const baseUrl = `http://localhost:${port}`;
      try {
        await waitUntilReady(
          `${baseUrl}${options.readyPath ?? "/"}`,
          options.timeoutMs ?? 30_000,
          () => output,
        );
      } catch (error) {
        // A suite whose start() threw may never call stop().
        await stop();
        throw error;
      }
      return { baseUrl };
    },

    stop,
  };
}

const STOP_GRACE_MS = 5_000;

// SIGTERM to the whole group, then SIGKILL whatever's left after a grace
// period. Waits on the group, not just the launcher: the launcher can exit
// while the server it started is still shutting down.
async function stopProcessGroup(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return;
  signalGroup(pid, "SIGTERM");
  const deadline = Date.now() + STOP_GRACE_MS;
  while (groupAlive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (groupAlive(pid)) signalGroup(pid, "SIGKILL");
}

function signalGroup(pid: number, signal: NodeJS.Signals) {
  try { process.kill(-pid, signal); } catch { /* the group is gone */ }
}

// Signal 0 checks for existence without sending anything.
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => reject(new Error("Could not determine a free port")));
        return;
      }
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

async function waitUntilReady(url: string, timeoutMs: number, getOutput: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      await fetch(url);
      return;
    } catch (e) {
      lastError = e;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  throw new Error(
    `Server never became ready at ${url} within ${timeoutMs}ms.\n` +
    `Last error: ${String(lastError)}\n` +
    `Process output:\n${getOutput()}`,
  );
}
