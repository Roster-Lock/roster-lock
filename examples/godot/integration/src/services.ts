// Runs the example's four services as local processes (no Docker):
// folder-tar download provider, single-host relay, WebRTC game coordinator
// and the hardcode-quick matchmaker, which registers itself with the relay.
import { spawn, ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { LOCK_FILE, PIECES_DIR, PORTS, REPO_DIR } from "./paths.js";

const TSX = join(createRequire(import.meta.url).resolve("tsx/package.json"), "../dist/cli.mjs");
// Example-only secrets, not real ones.
const COORDINATOR_API_KEY = "0".repeat(64);
const ADMIN = { username: "admin", password: "example-admin-password" };

export type Services = {
  urls: { download: string, relay: string, matchmaker: string, coordinator: string },
  stop(): Promise<void>,
};

type Service = { name: string, dir: string, port: number, health: string, env: Record<string, string> };

function url(port: number) { return `http://localhost:${port}`; }

async function waitForHealth(name: string, health: string, child: ChildProcess, output: () => string) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`${name} exited (${child.exitCode}):\n${output()}`);
    try { if ((await fetch(health)).ok) return; } catch { /* not up yet */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${name} didn't come up:\n${output()}`);
}

// Fails if something already answers on a service's port - otherwise the
// health checks would pass against it and the caller would test whatever
// that is (say, services left running from an older checkout).
async function ensurePortsFree() {
  for (const [name, port] of Object.entries(PORTS)) {
    const answered = await fetch(`http://localhost:${port}/`).then(() => true, () => false);
    if (answered) throw new Error(`port ${port} (${name}) is already in use - stop whatever runs there (an earlier pnpm services?)`);
  }
}

export async function startServices({ quiet = true }: { quiet?: boolean } = {}): Promise<Services> {
  await ensurePortsFree();
  const scratch = mkdtempSync(join(tmpdir(), "roster-lock-godot-services-"));
  const urls = {
    download: url(PORTS.download), relay: url(PORTS.relay),
    matchmaker: url(PORTS.matchmaker), coordinator: url(PORTS.coordinator),
  };
  const children: Array<ChildProcess> = [];

  async function start({ name, dir, port, health, env }: Service) {
    const child = spawn(process.execPath, [TSX, "src/index.ts"], {
      cwd: join(REPO_DIR, dir),
      env: { ...process.env, NODE_ENV: "development", PORT: String(port), ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    let log = "";
    const keep = (chunk: Buffer) => {
      log += chunk;
      if (!quiet) process.stdout.write(`[${name}] ${chunk}`);
    };
    child.stdout!.on("data", keep);
    child.stderr!.on("data", keep);
    await waitForHealth(name, health, child, () => log);
  }

  const stop = async () => {
    for (const child of children) child.kill();
    await Promise.all(children.map((child) => child.exitCode !== null
      ? undefined : new Promise((resolve) => child.once("exit", resolve))));
    rmSync(scratch, { recursive: true, force: true });
  };

  try {
    await Promise.all([
      start({
        name: "download-provider", dir: "examples/services/download-provider/folder-tar",
        port: PORTS.download, health: `${urls.download}/health`, env: { PIECES_DIR },
      }),
      start({
        name: "relay", dir: "core/relay-server/single-host",
        port: PORTS.relay, health: `${urls.relay}/api/v1/`,
        env: {
          JWT_SECRET: "example-jwt-secret-that-is-long-enough-to-pass",
          INITIAL_ADMIN_USERNAME: ADMIN.username, INITIAL_ADMIN_PASSWORD: ADMIN.password,
        },
      }),
      start({
        name: "game-coordinator", dir: "examples/services/game-coordinator/webrtc",
        port: PORTS.coordinator, health: `${urls.coordinator}/health`, env: { COORDINATOR_API_KEY },
      }),
    ]);
    await start({
      name: "matchmaker", dir: "examples/services/matchmaker/hardcode-quick",
      port: PORTS.matchmaker, health: `${urls.matchmaker}/health`,
      env: {
        LOCK_FILE,
        KEYS_FILE: join(scratch, "matchmaker-keys.json"),
        RELAY_SERVER_URL: urls.relay,
        PUBLIC_RELAY_SERVER_URL: urls.relay,
        GAME_COORDINATOR_URL: urls.coordinator,
        COORDINATOR_API_KEY,
        RELAY_ADMIN_USERNAME: ADMIN.username,
        RELAY_ADMIN_PASSWORD: ADMIN.password,
      },
    });
  } catch (error) {
    await stop();
    throw error;
  }
  return { urls, stop };
}
