// Starting an example's services, either as local processes ("local", the
// default - quick to start) or through the example's docker-compose.yaml
// ("docker" - the same images a deployment would build).
//
// An example describes each service once (a ServiceDefinition): its
// docker-compose service name, host port and health path, plus how to run it
// locally and with what environment. Docker mode takes the environment from
// docker-compose.yaml instead, so the compose file also runs on its own
// (`docker compose up --build`). Locally every service is on
// localhost, so URLs come from ctx.url(name); the rest of the configuration
// (api keys, signing keys, admin logins) is usually the same env files the
// compose file loads.
//
// Registering the matchmaker with the relay is examples/utils/docker/
// register-matchmaker.mjs in both modes: a one-shot `register-matchmaker`
// service in docker-compose.yaml (`docker compose run`), run directly with
// the stack's `register` environment locally.
//
// State is fresh on every start: local services persist into a temp folder
// removed on stop, and docker mode runs `docker compose down` on stop.
import { spawn, ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { writeEnvFile } from "./env";
import { runToCompletion } from "./process";

export type Mode = "local" | "docker";
// Which relay implementation runs in local mode. Docker always runs the
// cloudflare one (core/relay-server/cloudflare's Dockerfile, under wrangler).
export type RelayVariant = "single-host" | "cloudflare";

// Local mode only - docker mode reads docker-compose.yaml.
export type ServiceContext = {
  relay: RelayVariant,
  /** `service`'s URL - http://localhost:<port>. */
  url(service: string): string,
  /** A temp folder for this start, removed on stop. */
  scratch: string,
};

export type LocalRunner =
  // `tsx <entry>` (default src/index.ts) in `dir`, with the service's env.
  | { kind: "tsx", dir: string, entry?: string }
  // `wrangler dev` in `dir` (with its own node_modules' wrangler), the
  // service's env passed as worker vars and state kept in the scratch folder.
  // `d1` applies a schema to a local D1 database first - wrangler dev never
  // runs migrations itself.
  | { kind: "wrangler", dir: string, d1?: { database: string, schema: string } };

export type ServiceDefinition = {
  /** The service's name in docker-compose.yaml - also its hostname there. */
  name: string,
  /** The host port it's published on (docker) or listens on (local). */
  port: number,
  /** Path that answers 200 once it's up, e.g. "/health". */
  health: string,
  /** Services that must be healthy before this one starts. */
  dependsOn?: Array<string>,
  /** Its environment (PORT and NODE_ENV are set for you) - undefined values are left out. */
  env?: (ctx: ServiceContext) => Record<string, string | undefined>,
  local: (ctx: ServiceContext) => LocalRunner,
  /** Runs before any service starts, e.g. to build a client it serves. */
  prepare?: (ctx: ServiceContext) => Promise<void>,
};

export type StackDefinition = {
  /** For logs and temp folder names. */
  name: string,
  /** The folder holding the example's docker-compose.yaml. */
  composeDir: string,
  services: Array<ServiceDefinition>,
  /**
   * Local mode: register-matchmaker.mjs's environment, run once every service
   * is healthy. Docker mode runs docker-compose.yaml's own register-matchmaker
   * service instead, which must exist when this is set. Leave it out if the
   * matchmaker registers itself.
   */
  register?: (ctx: ServiceContext) => Record<string, string>,
};

export type StartOptions = {
  mode?: Mode,
  relay?: RelayVariant,
  /** Keep the services' output to yourself (still shown if one fails to start). */
  quiet?: boolean,
  /** Aborting stops whatever has started and rejects. */
  signal?: AbortSignal,
};

export type RunningServices = {
  mode: Mode,
  relay: RelayVariant,
  /** Each service's public URL, by service name. */
  urls: Record<string, string>,
  /** Resolves if a service stops on its own after starting. */
  exited: Promise<{ service: string, code: number | null }>,
  /** Stops every service and removes their state. */
  stop(): Promise<void>,
  /** stop(), without waiting for anything to shut down gracefully. */
  kill(): Promise<void>,
};

const HEALTH_TIMEOUT_MS = 120_000;
const STOP_GRACE_MS = 10_000;
const LOG_TAIL_LINES = 200;
const TSX_CLI = require.resolve("tsx/cli");
// examples/utils/{src,dist}/integration -> examples/utils/docker
const REGISTER_SCRIPT = path.resolve(__dirname, "../../docker/register-matchmaker.mjs");

export function publicUrls(stack: StackDefinition): Record<string, string> {
  return Object.fromEntries(stack.services.map((service) => [service.name, localUrl(service.port)]));
}

/**
 * For scripts that expect the services already running (`pnpm start-services`
 * in another terminal): fails with a pointer to it if any isn't answering.
 */
export async function assertServicesUp(stack: StackDefinition): Promise<Record<string, string>> {
  const down: Array<string> = [];
  await Promise.all(stack.services.map(async (service) => {
    if(!(await isHealthy(localUrl(service.port) + service.health))) down.push(`${service.name} (${localUrl(service.port)})`);
  }));
  if(down.length > 0){
    throw new Error(`Not running: ${down.join(", ")} - start the services first with \`pnpm start-services\``);
  }
  return publicUrls(stack);
}

export function startServices(stack: StackDefinition, options: StartOptions = {}): Promise<RunningServices> {
  return options.mode === "docker" ? startDocker(stack, options) : startLocal(stack, options);
}

export type ServicesLaunch = {
  started: Promise<RunningServices>,
  /** Stops the services - aborting the start if it's still going. */
  stop(): Promise<void>,
  kill(): Promise<void>,
};

/**
 * startServices, plus a stop() that's safe to call at any point - before the
 * start finished too (a Ctrl+C mid-startup), when there's no RunningServices
 * to stop yet.
 */
export function launchServices(stack: StackDefinition, options: Omit<StartOptions, "signal"> = {}): ServicesLaunch {
  const controller = new AbortController();
  const started = startServices(stack, { ...options, signal: controller.signal });
  // Callers that only ever stop() it shouldn't get an unhandled rejection.
  started.catch(() => {});
  let stopping: Promise<void> | undefined;
  return {
    started,
    stop(){
      return stopping ??= (async () => {
        controller.abort();
        const running = await started.catch(() => undefined);
        await running?.stop();
      })();
    },
    async kill(){
      controller.abort();
      const running = await started.catch(() => undefined);
      await running?.kill();
    },
  };
}

// ---------------------------------------------------------------------------
// local
// ---------------------------------------------------------------------------

type LocalProcess = { name: string, child: ChildProcess, tail: Array<string> };

async function startLocal(stack: StackDefinition, options: StartOptions): Promise<RunningServices> {
  await ensurePortsFree(stack.services);
  const relay = options.relay ?? "single-host";
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), `roster-lock-${stack.name}-services-`));
  const ports = new Map(stack.services.map((service) => [service.name, service.port]));
  const urlOf = (name: string) => {
    const port = ports.get(name);
    if(port === undefined) throw new Error(`No service named "${name}" in ${stack.name}`);
    return localUrl(port);
  };
  const ctx: ServiceContext = { relay, scratch, url: urlOf };

  const processes: Array<LocalProcess> = [];
  let stopping = false;
  let reportExit!: (exit: { service: string, code: number | null }) => void;
  const exited = new Promise<{ service: string, code: number | null }>((resolve) => { reportExit = resolve; });

  const signalAll = (signal: NodeJS.Signals) => {
    for(const { child } of processes) killGroup(child, signal);
  };
  const waitAll = (ms: number) => Promise.race([
    Promise.all(processes.map(({ child }) => child.exitCode !== null || child.signalCode !== null
      ? undefined : new Promise((resolve) => child.once("exit", resolve)))),
    new Promise((resolve) => setTimeout(resolve, ms).unref()),
  ]);
  let stopped: Promise<void> | undefined;
  const stop = () => stopped ??= (async () => {
    stopping = true;
    signalAll("SIGTERM");
    await waitAll(STOP_GRACE_MS);
    signalAll("SIGKILL");
    fs.rmSync(scratch, { recursive: true, force: true });
  })();
  const kill = async () => {
    stopping = true;
    signalAll("SIGKILL");
    await waitAll(2_000);
    fs.rmSync(scratch, { recursive: true, force: true });
  };

  const startOne = async (service: ServiceDefinition) => {
    const env = definedEnv(service.env?.(ctx));
    const runner = service.local(ctx);
    let child: ChildProcess;
    if(runner.kind === "tsx"){
      child = spawn(process.execPath, [TSX_CLI, runner.entry ?? "src/index.ts"], {
        cwd: runner.dir,
        env: { ...process.env, NODE_ENV: "development", PORT: String(service.port), ...env },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
    } else {
      const wrangler = path.join(runner.dir, "node_modules/.bin/wrangler");
      if(!fs.existsSync(wrangler)) throw new Error(`${service.name}: no wrangler at ${wrangler} - run pnpm install`);
      const persistTo = path.join(scratch, service.name);
      const wranglerEnv = { ...process.env, WRANGLER_SEND_METRICS: "false" };
      if(runner.d1){
        const code = await runToCompletion(`${service.name}:d1`, wrangler, [
          "d1", "execute", runner.d1.database, "--local", "--file", runner.d1.schema, "--persist-to", persistTo,
        ], { cwd: runner.dir, env: wranglerEnv, signal: options.signal });
        if(code !== 0) throw new Error(`${service.name}: applying ${runner.d1.schema} to D1 failed`);
      }
      const envFile = path.join(scratch, `${service.name}.env`);
      writeEnvFile(envFile, env);
      child = spawn(wrangler, [
        "dev", "--port", String(service.port), "--ip", "localhost",
        "--persist-to", persistTo, "--env-file", envFile,
        "--inspector-port", String(await freePort()),
        "--show-interactive-dev-session=false",
      ], { cwd: runner.dir, env: wranglerEnv, stdio: ["ignore", "pipe", "pipe"], detached: true });
    }

    const proc: LocalProcess = { name: service.name, child, tail: [] };
    processes.push(proc);
    const onOutput = (chunk: Buffer) => {
      for(const line of chunk.toString().split("\n")){
        if(!line) continue;
        proc.tail.push(line);
        if(proc.tail.length > LOG_TAIL_LINES) proc.tail.shift();
        if(!options.quiet) console.log(`[${service.name}] ${line}`);
      }
    };
    child.stdout!.on("data", onOutput);
    child.stderr!.on("data", onOutput);
    child.on("exit", (code) => { if(!stopping) reportExit({ service: service.name, code }); });
    await waitForHealth(service.name, localUrl(service.port) + service.health, child, proc.tail, options);
    console.log(`[${stack.name}] ${service.name} is up on ${localUrl(service.port)}`);
  };

  const onAbort = () => { stop(); };
  options.signal?.addEventListener("abort", onAbort);
  try {
    options.signal?.throwIfAborted();
    for(const service of stack.services) await service.prepare?.(ctx);
    for(const wave of startOrder(stack.services)){
      options.signal?.throwIfAborted();
      await Promise.all(wave.map(startOne));
    }
    if(stack.register){
      const code = await runToCompletion("register-matchmaker", process.execPath, [REGISTER_SCRIPT], {
        env: { ...process.env, ...stack.register(ctx) }, signal: options.signal,
      });
      if(code !== 0) throw new Error("Registering the matchmaker with the relay failed");
    }
  } catch(error){
    await stop();
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
  }
  return { mode: "local", relay, urls: publicUrls(stack), exited, stop, kill };
}

// The process's whole group (it's spawned detached, so it leads one): tsx
// and wrangler each run the real server as a child of their own.
function killGroup(child: ChildProcess, signal: NodeJS.Signals){
  if(child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(-child.pid, signal); } catch { /* already gone */ }
}

// Waves of services whose dependencies are all in earlier waves.
function startOrder(services: Array<ServiceDefinition>): Array<Array<ServiceDefinition>> {
  const names = new Set(services.map((service) => service.name));
  const started = new Set<string>();
  const waves: Array<Array<ServiceDefinition>> = [];
  let remaining = services;
  while(remaining.length > 0){
    const wave = remaining.filter((service) => (service.dependsOn ?? []).every((dep) => started.has(dep) || !names.has(dep)));
    if(wave.length === 0) throw new Error(`Circular dependsOn among: ${remaining.map((service) => service.name).join(", ")}`);
    wave.forEach((service) => started.add(service.name));
    remaining = remaining.filter((service) => !wave.includes(service));
    waves.push(wave);
  }
  return waves;
}

// ---------------------------------------------------------------------------
// docker
// ---------------------------------------------------------------------------

async function startDocker(stack: StackDefinition, options: StartOptions): Promise<RunningServices> {
  if(options.relay === "single-host"){
    console.warn(`[${stack.name}] docker mode always runs the cloudflare relay - ignoring --relay single-host`);
  }
  await ensurePortsFree(stack.services);
  const compose = (prefix: string, ...args: Array<string>) =>
    runToCompletion(prefix, "docker", ["compose", ...args], { cwd: stack.composeDir });

  let logs: ChildProcess | undefined;
  let poll: NodeJS.Timeout | undefined;
  let stopping = false;
  let reportExit!: (exit: { service: string, code: number | null }) => void;
  const exited = new Promise<{ service: string, code: number | null }>((resolve) => { reportExit = resolve; });

  let stopped: Promise<void> | undefined;
  const stop = () => stopped ??= (async () => {
    stopping = true;
    clearInterval(poll);
    logs?.kill();
    console.log(`[${stack.name}] docker compose down...`);
    await compose("docker-compose", "down");
  })();
  const kill = async () => {
    stopping = true;
    clearInterval(poll);
    logs?.kill();
    await compose("docker-compose", "kill");
    await stop();
  };

  const onAbort = () => { stop(); };
  options.signal?.addEventListener("abort", onAbort);
  try {
    console.log(`[${stack.name}] docker compose up...`);
    // --build: without it compose reuses whatever image was last built, so an
    // edit to a service silently isn't in the run. Layer caching keeps it
    // quick when nothing changed. The services are named because --wait
    // counts any exited container as a failure - register-matchmaker exiting
    // 0 included - so the one-shot runs separately below.
    const code = await runToCompletion("docker-compose", "docker", [
      "compose", "up", "-d", "--build", "--wait", ...stack.services.map((service) => service.name),
    ], { cwd: stack.composeDir, signal: options.signal });
    if(code !== 0) throw new Error("docker compose up failed");
    for(const service of stack.services){
      options.signal?.throwIfAborted();
      await waitForHealth(service.name, localUrl(service.port) + service.health, undefined, [], options);
    }
    if(stack.register){
      const registered = await runToCompletion("register-matchmaker", "docker", [
        "compose", "run", "--rm", "--no-deps", "register-matchmaker",
      ], { cwd: stack.composeDir, signal: options.signal });
      if(registered !== 0) throw new Error("Registering the matchmaker with the relay failed");
    }
  } catch(error){
    await stop();
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
  }

  if(!options.quiet){
    logs = spawn("docker", ["compose", "logs", "--follow", "--no-color", "--since", "0s"], {
      cwd: stack.composeDir, stdio: ["ignore", "inherit", "inherit"],
    });
  }
  // A container that stops on its own (crashed) ends the run, as a local
  // process exiting does. Only the stack's services - one-shots like
  // register-matchmaker are meant to exit.
  const watched = new Set(stack.services.map((service) => service.name));
  poll = setInterval(async () => {
    const states = await composeStates(stack.composeDir, ["compose", "ps", "--all", "--format", "json"]);
    const dead = states.find((state) => watched.has(state.Service) && state.State !== "running");
    if(dead && !stopping){
      clearInterval(poll);
      reportExit({ service: dead.Service, code: dead.ExitCode ?? null });
    }
  }, 3_000);
  return { mode: "docker", relay: "cloudflare", urls: publicUrls(stack), exited, stop, kill };
}

type ComposeState = { Service: string, State: string, ExitCode?: number };

// `docker compose ps --format json` prints one JSON object per line (or, in
// older versions, one array).
function composeStates(cwd: string, args: Array<string>): Promise<Array<ComposeState>> {
  return new Promise((resolve) => {
    const child = spawn("docker", args, { cwd, stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.on("error", () => resolve([]));
    child.on("exit", () => {
      try {
        const trimmed = out.trim();
        if(!trimmed) return resolve([]);
        if(trimmed.startsWith("[")) return resolve(JSON.parse(trimmed));
        resolve(trimmed.split("\n").map((line) => JSON.parse(line)));
      } catch {
        resolve([]);
      }
    });
  });
}

// ---------------------------------------------------------------------------
// shared
// ---------------------------------------------------------------------------

function localUrl(port: number){
  return `http://localhost:${port}`;
}

function definedEnv(env: Record<string, string | undefined> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(env ?? {}).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

async function isHealthy(url: string): Promise<boolean> {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(2_000) })).ok;
  } catch {
    return false;
  }
}

async function waitForHealth(
  name: string, url: string, child: ChildProcess | undefined, tail: Array<string>, options: StartOptions,
){
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  while(Date.now() < deadline){
    options.signal?.throwIfAborted();
    if(child && (child.exitCode !== null || child.signalCode !== null)){
      throw new Error(`${name} exited (${child.exitCode ?? child.signalCode}) before it was up:${formatTail(tail, options)}`);
    }
    if(await isHealthy(url)) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${name} didn't answer ${url} within ${HEALTH_TIMEOUT_MS / 1000}s:${formatTail(tail, options)}`);
}

// Its output was already printed unless quiet.
function formatTail(tail: Array<string>, options: StartOptions){
  return options.quiet && tail.length > 0 ? `\n${tail.join("\n")}` : "";
}

// Something already answering on a service's port would pass its health
// check, and the run would test whatever that is (services left running from
// an earlier start, or another example's).
async function ensurePortsFree(services: Array<ServiceDefinition>){
  const taken: Array<string> = [];
  await Promise.all(services.map(async (service) => {
    const inUse = await Promise.all(["127.0.0.1", "::1"].map((host) => canConnect(host, service.port)));
    if(inUse.some(Boolean)) taken.push(`${service.port} (${service.name})`);
  }));
  if(taken.length > 0){
    throw new Error(`Port(s) already in use: ${taken.join(", ")} - stop whatever runs there (services from an earlier start-services?)`);
  }
}

function canConnect(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (result: boolean) => { socket.destroy(); resolve(result); };
    socket.setTimeout(1_000, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}
