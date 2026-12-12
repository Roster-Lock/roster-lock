import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { canonicalJSONStringify } from "@roster-lock/utils";
import {
  createProcessHarness, RelayHarness, CONFORMANCE_CONFIG, generateMachineDef, registerMatchmaker, createRoom, MachineDef,
} from "@roster-lock/relay-conformance";
import { makeLock, HERO, MAGE, stage } from "../src/cases.js";
import { findCargo } from "./rust-toolchain.js";

// Two native/rust machines (roster-lock-room) run a room against a real
// single-host relay: the signed URLs, the WebSocket, the protocol, scripts
// and the relay's final-selection comparison, end to end.
const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const WORKSPACE = join(PACKAGE_DIR, "../../native/rust");
const ROOM_BIN = join(WORKSPACE, "target/release/roster-lock-room");
const SINGLE_HOST_DIR = dirname(createRequire(import.meta.url).resolve("@roster-lock/relay-server-hosted/package.json"));

const cargo = findCargo();
if(cargo){
  execFileSync(cargo, ["build", "--release", "--bin", "roster-lock-room"], { cwd: WORKSPACE, stdio: ["ignore", "ignore", "inherit"] });
}

type Outcome = { ok: true, finalSelection: unknown, downloadResults: unknown } | { ok: false, error: string };

function joinRoom(baseUrl: string, roomId: string, machine: MachineDef, playerSelections: unknown): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    const child = spawn(ROOM_BIN, [], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("exit", () => {
      try { resolve(JSON.parse(stdout.trim().split("\n").at(-1)!)); }
      catch { reject(new Error(`roster-lock-room printed no result\n${stderr}`)); }
    });
    child.stdin.end(JSON.stringify({
      relayUrl: baseUrl, roomId, privateKey: machine.keys.privateSigningKey, playerSelections, lock: makeLock(),
    }));
  });
}

const describeIfCargo = cargo && existsSync(ROOM_BIN) ? describe : describe.skip;

describeIfCargo("native/rust machines on a live single-host relay", () => {
  let harness: RelayHarness;
  let baseUrl: string;

  beforeAll(async () => {
    harness = createProcessHarness((port, config) => ({
      command: "npx",
      args: ["tsx", "src/index.ts"],
      cwd: SINGLE_HOST_DIR,
      env: {
        ...process.env,
        PORT: String(port),
        ...(config.auth === "local" ? {
          JWT_SECRET: config.jwtSecret,
          INITIAL_ADMIN_USERNAME: config.initialAdmin.username,
          INITIAL_ADMIN_PASSWORD: config.initialAdmin.password,
        } : {}),
      },
    }));
    ({ baseUrl } = await harness.start({ ...CONFORMANCE_CONFIG, pluginManifestCommit: undefined }));
  }, 60_000);

  afterAll(async () => { await harness?.stop(); });

  async function newRoom(machines: Array<MachineDef>){
    const login = await fetch(`${baseUrl}/api/v1/admin/login`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(CONFORMANCE_CONFIG.initialAdmin),
    });
    const { token } = await login.json() as { token: string };
    const matchmaker = await registerMatchmaker(baseUrl, token, `native-${Math.random().toString(36).slice(2)}`);
    return createRoom(baseUrl, matchmaker, machines);
  }

  it("two Rust machines agree on the final selection", async () => {
    const machines = [await generateMachineDef("rust-a", "Rust A"), await generateMachineDef("rust-b", "Rust B")];
    const roomId = await newRoom(machines);
    const [a, b] = await Promise.all([
      joinRoom(baseUrl, roomId, machines[0], { "0": { character: [HERO], stage: [stage("beach"), stage("forest")] } }),
      joinRoom(baseUrl, roomId, machines[1], { "0": { character: [MAGE], stage: [stage("mountain")] } }),
    ]);
    expect(a, JSON.stringify(a)).toMatchObject({ ok: true });
    expect(b, JSON.stringify(b)).toMatchObject({ ok: true });
    if(!a.ok || !b.ok) return;
    expect(canonicalJSONStringify(a.finalSelection)).toBe(canonicalJSONStringify(b.finalSelection));
    const final = a.finalSelection as Record<string, { type: string, value: any }>;
    expect(final.character.value[`${machines[0].keys.publicVerificationKey}:0`]).toEqual([HERO]);
    expect(final.character.value[`${machines[1].keys.publicVerificationKey}:0`]).toEqual([MAGE]);
    // The merge script picked one of the three stage picks.
    expect(final.stage.type).toBe("shared");
    expect(["beach", "forest", "mountain"]).toContain(final.stage.value[0].id);
  }, 60_000);

  it("both machines see the room fail when one player's selection breaks the lock", async () => {
    const machines = [await generateMachineDef("rust-c", "Rust C"), await generateMachineDef("rust-d", "Rust D")];
    const roomId = await newRoom(machines);
    const [c, d] = await Promise.all([
      joinRoom(baseUrl, roomId, machines[0], { "0": { character: [HERO], stage: [stage("beach")] } }),
      joinRoom(baseUrl, roomId, machines[1], { "0": { character: [MAGE], stage: [stage("cave")] } }),
    ]);
    for(const outcome of [c, d]){
      expect(outcome.ok).toBe(false);
      if(!outcome.ok) expect(outcome.error).toMatch(/Banned piece cave/);
    }
  }, 60_000);
});
