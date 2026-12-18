import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { createServer, Server } from "node:http";
import { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { gzipSync } from "node:zlib";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { canonicalJSONStringify } from "@roster-lock/utils";
import { calculatePieceVersion } from "@roster-lock/shared";
import type { RosterLockV1Config } from "@roster-lock/types";
import {
  createProcessHarness, RelayHarness, CONFORMANCE_CONFIG, generateMachineDef, registerMatchmaker, createRoom, MachineDef,
} from "@roster-lock/relay-conformance";
import { makeLock, HERO, MAGE, stage } from "../src/cases.js";
import { findCargo } from "./rust-toolchain.js";

// native/rust machines run rooms against a real single-host relay - two
// roster-lock-room binaries, and one alongside a C program on librosterlock
// (native/rust/c/examples/room.c), and one alongside Godot running the
// GDExtension (native/wrappers/godot/project/tests/room.gd): the signed URLs, the WebSocket, the protocol, scripts
// the relay's final-selection comparison and the piece downloads, end to end.
const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const WORKSPACE = join(PACKAGE_DIR, "../../native/rust");
const ROOM_BIN = join(WORKSPACE, "target/release/roster-lock-room");
const C_ROOM_SOURCE = join(WORKSPACE, "c/examples/room.c");
const GODOT_WRAPPER = join(PACKAGE_DIR, "../../native/wrappers/godot");
const SINGLE_HOST_DIR = dirname(createRequire(import.meta.url).resolve("@roster-lock/relay-server-hosted/package.json"));

const cargo = findCargo();
if(cargo){
  for(const args of [["--bin", "roster-lock-room"], ["-p", "roster-lock-c", "--lib"]]){
    execFileSync(cargo, ["build", "--release", ...args], { cwd: WORKSPACE, stdio: ["ignore", "ignore", "inherit"] });
  }
}

// room.c built against the release librosterlock, when there's a C compiler.
function buildCRoom(outDir: string): string | undefined {
  const lib = join(WORKSPACE, "target/release");
  const out = join(outDir, "room-c");
  try {
    execFileSync(process.env.CC ?? "cc", [
      C_ROOM_SOURCE, "-I", join(WORKSPACE, "c/include"), "-L", lib, `-Wl,-rpath,${lib}`, "-lrosterlock", "-o", out,
    ], { stdio: ["ignore", "ignore", "inherit"] });
    return out;
  } catch { return undefined; }
}

// ---------------------------------------------------------------- downloadable pieces

// A ustar archive of regular files, gzipped.
function tarGz(files: Array<[string, Buffer]>): Buffer {
  const blocks: Array<Buffer> = [];
  for(const [name, content] of files){
    const header = Buffer.alloc(512);
    header.write(name, 0);
    header.write("0000644\0", 100);
    header.write(content.length.toString(8).padStart(11, "0") + "\0", 124);
    header.write("00000000000\0", 136);
    header.write("        ", 148);
    header.write("0", 156);
    header.write("ustar\0" + "00", 257);
    const sum = header.reduce((total, byte) => total + byte, 0);
    header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    blocks.push(header, content, Buffer.alloc((512 - content.length % 512) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

const DATA_ASSET = { name: "data", classification: "logic", count: "*", glob: ["*.json"] };

// makeLock() with every roster piece made real: one <id>.json file, served
// as <pieceType>/<id>.tar.gz from `server`, its version computed by the TS
// calculatePieceVersion.
async function downloadableLock(server: PieceServer): Promise<RosterLockV1Config> {
  const lock = makeLock();
  for(const definition of Object.values(lock.engine.pieceDefinitions)){
    (definition as { assets: unknown }).assets = [DATA_ASSET];
  }
  for(const [pieceType, roster] of Object.entries(lock.rosters)){
    for(const piece of roster){
      const content = Buffer.from(JSON.stringify({ pieceType, id: piece.id }));
      const files = new Map([[`${piece.id}.json`, { assets: [DATA_ASSET as never] }]]);
      piece.version = await calculatePieceVersion(files, async () => ({
        byteSize: content.byteLength, stream: (async function*(){ yield new Uint8Array(content); })(),
      }));
      piece.downloadSources = [server.serve(`/${pieceType}/${piece.id}.tar.gz`, tarGz([[`${piece.id}.json`, content]]))];
    }
  }
  return lock;
}

type PieceServer = { serve(path: string, body: Buffer): string, requests: Array<string>, close(): Promise<void> };

async function startPieceServer(): Promise<PieceServer> {
  const bodies = new Map<string, Buffer>();
  const requests: Array<string> = [];
  const server: Server = createServer((request, response) => {
    requests.push(request.url!);
    const body = bodies.get(request.url!);
    if(!body){ response.writeHead(404).end(); return; }
    response.writeHead(200, { "Content-Length": body.length }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    requests,
    serve(path, body){ bodies.set(path, body); return `http://localhost:${port}${path}`; },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

type Outcome = { ok: true, finalSelection: unknown, downloadResults: unknown } | { ok: false, error: string };

type Join = { lock: RosterLockV1Config, piecesFolder: string };

// Godot ($GODOT, ~/.local/bin/godot or godot on PATH) with the extension
// built, or undefined. The project is imported once first: Godot 4.8 can
// crash on exit after a gdext project's first headless import (see the
// wrapper's README), so its exit status is ignored.
function prepareGodot(): string | undefined {
  const candidates = [process.env.GODOT, join(homedir(), ".local/bin/godot"), "godot"].filter(Boolean) as Array<string>;
  const godot = candidates.find((candidate) => {
    try { execFileSync(candidate, ["--version", "--headless"], { stdio: "ignore" }); return true; }
    catch { return false; }
  });
  if(!godot || !cargo) return undefined;
  execFileSync(cargo, ["build"], { cwd: GODOT_WRAPPER, stdio: ["ignore", "ignore", "inherit"] });
  try { execFileSync(godot, ["--headless", "--path", join(GODOT_WRAPPER, "project"), "--import"], { stdio: "ignore" }); }
  catch { /* see above */ }
  return godot;
}

// A program that joins a room: a path to run with the request on stdin, or a
// function giving the command for a request written to a file.
type Program = string | ((requestFile: string) => [string, Array<string>]);

// All three programs print their result as the last stdout line: roster-lock-room
// as {ok, ...}, room.c as the final room event.
function toOutcome(last: any): Outcome {
  if(last.type === "completed") return { ok: true, finalSelection: last.finalSelection, downloadResults: last.downloadResults };
  if(last.type === "failed") return { ok: false, error: last.reason };
  return last;
}

function joinRoom(
  baseUrl: string, roomId: string, machine: MachineDef, playerSelections: unknown, { lock, piecesFolder }: Join, program: Program = ROOM_BIN,
): Promise<Outcome> {
  const request = JSON.stringify({
    relayUrl: baseUrl, roomId, privateKey: machine.keys.privateSigningKey, playerSelections, lock, piecesFolder,
  });
  let command: string, args: Array<string> = [];
  if(typeof program === "string") command = program;
  else {
    const file = `${piecesFolder}.request.json`;
    writeFileSync(file, request);
    [command, args] = program(file);
  }
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("exit", () => {
      try { resolve(toOutcome(JSON.parse(stdout.trim().split("\n").at(-1)!))); }
      catch { reject(new Error(`${command} printed no result\n${stdout}\n${stderr}`)); }
    });
    child.stdin.end(typeof program === "string" ? request : "");
  });
}

const describeIfCargo = cargo && existsSync(ROOM_BIN) ? describe : describe.skip;

describeIfCargo("native/rust machines on a live single-host relay", () => {
  let harness: RelayHarness;
  let baseUrl: string;
  let pieceServer: PieceServer;
  let lock: RosterLockV1Config;
  let scratch: string;
  const folder = (name: string) => join(scratch, name);

  beforeAll(async () => {
    pieceServer = await startPieceServer();
    lock = await downloadableLock(pieceServer);
    scratch = mkdtempSync(join(tmpdir(), "roster-lock-live-relay-"));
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

  afterAll(async () => {
    await harness?.stop();
    await pieceServer?.close();
    if(scratch) rmSync(scratch, { recursive: true, force: true });
  });

  async function newRoom(machines: Array<MachineDef>){
    const login = await fetch(`${baseUrl}/api/v1/admin/login`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(CONFORMANCE_CONFIG.initialAdmin),
    });
    const { token } = await login.json() as { token: string };
    const matchmaker = await registerMatchmaker(baseUrl, token, `native-${Math.random().toString(36).slice(2)}`);
    return createRoom(baseUrl, matchmaker, machines);
  }

  it("two Rust machines agree on the final selection and download its pieces", async () => {
    const machines = [await generateMachineDef("rust-a", "Rust A"), await generateMachineDef("rust-b", "Rust B")];
    const play = async (folders: [string, string]) => {
      const roomId = await newRoom(machines);
      return Promise.all([
        joinRoom(baseUrl, roomId, machines[0], { "0": { character: [HERO], stage: [stage("beach"), stage("forest")] } }, { lock, piecesFolder: folders[0] }),
        joinRoom(baseUrl, roomId, machines[1], { "0": { character: [MAGE], stage: [stage("mountain")] } }, { lock, piecesFolder: folders[1] }),
      ]);
    };
    const [a, b] = await play([folder("a"), folder("b")]);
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

    // Each machine downloaded the final selection's pieces into its own folder.
    const stageId = final.stage.value[0].id;
    for(const outcome of [a, b]){
      const results = outcome.downloadResults as Record<string, Record<string, { origin: string, folder: string }>>;
      expect(Object.keys(results.character).sort()).toEqual(["hero", "mage"]);
      expect(Object.keys(results.weapon).sort()).toEqual(["staff", "sword"]); // mage selected the staff
      expect(Object.keys(results.stage)).toEqual([stageId]);
      for(const byId of Object.values(results)){
        for(const result of Object.values(byId)) expect(result.origin).toBe("downloaded");
      }
      expect(existsSync(join(results.character.hero.folder, "hero.json"))).toBe(true);
    }

    // A second room with the same folders finds every piece already there.
    pieceServer.requests.length = 0;
    const [c, d] = await play([folder("a"), folder("b")]);
    for(const outcome of [c, d]){
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true });
      if(!outcome.ok) continue;
      const results = outcome.downloadResults as Record<string, Record<string, { origin: string, folder: string }>>;
      // The merge script may draw a different stage this time.
      for(const [pieceType, byId] of Object.entries(results)){
        for(const [id, result] of Object.entries(byId)){
          if(pieceType !== "stage" || id === stageId) expect(result.origin).toBe("indexed");
        }
      }
    }
    expect(pieceServer.requests.filter((url) => !url.startsWith("/stage/"))).toEqual([]);
  }, 60_000);

  it("both machines see the room fail when one player's selection breaks the lock", async () => {
    const machines = [await generateMachineDef("rust-c", "Rust C"), await generateMachineDef("rust-d", "Rust D")];
    const roomId = await newRoom(machines);
    const [c, d] = await Promise.all([
      joinRoom(baseUrl, roomId, machines[0], { "0": { character: [HERO], stage: [stage("beach")] } }, { lock, piecesFolder: folder("c") }),
      joinRoom(baseUrl, roomId, machines[1], { "0": { character: [MAGE], stage: [stage("cave")] } }, { lock, piecesFolder: folder("d") }),
    ]);
    for(const outcome of [c, d]){
      expect(outcome.ok).toBe(false);
      if(!outcome.ok) expect(outcome.error).toMatch(/Banned piece cave/);
    }
  }, 60_000);

  it("a Rust machine and a C machine (librosterlock) complete a room together", async (context) => {
    const cRoom = buildCRoom(scratch);
    if(!cRoom) return context.skip();
    const machines = [await generateMachineDef("rust-e", "Rust E"), await generateMachineDef("c-f", "C F")];
    const roomId = await newRoom(machines);
    const [rust, c] = await Promise.all([
      joinRoom(baseUrl, roomId, machines[0], { "0": { character: [HERO], stage: [stage("beach")] } }, { lock, piecesFolder: folder("e") }),
      joinRoom(baseUrl, roomId, machines[1], { "0": { character: [MAGE], stage: [stage("forest")] } }, { lock, piecesFolder: folder("f") }, cRoom),
    ]);
    expect(rust, JSON.stringify(rust)).toMatchObject({ ok: true });
    expect(c, JSON.stringify(c)).toMatchObject({ ok: true });
    if(!rust.ok || !c.ok) return;
    expect(canonicalJSONStringify(c.finalSelection)).toBe(canonicalJSONStringify(rust.finalSelection));
    const results = c.downloadResults as Record<string, Record<string, { origin: string, folder: string }>>;
    expect(results.character.mage.origin).toBe("downloaded");
    expect(existsSync(join(results.character.mage.folder, "mage.json"))).toBe(true);
  }, 60_000);

  it("a Rust machine and a Godot machine (the GDExtension) complete a room together", async (context) => {
    const godot = prepareGodot();
    if(!godot) return context.skip();
    const project = join(GODOT_WRAPPER, "project");
    const godotRoom: Program = (file) => [godot, ["--headless", "--path", project, "--script", "res://tests/room.gd", "--", file]];
    const machines = [await generateMachineDef("rust-g", "Rust G"), await generateMachineDef("godot-h", "Godot H")];
    const roomId = await newRoom(machines);
    const [rust, fromGodot] = await Promise.all([
      joinRoom(baseUrl, roomId, machines[0], { "0": { character: [HERO], stage: [stage("beach")] } }, { lock, piecesFolder: folder("g") }),
      joinRoom(baseUrl, roomId, machines[1], { "0": { character: [MAGE], stage: [stage("forest")] } }, { lock, piecesFolder: folder("h") }, godotRoom),
    ]);
    expect(rust, JSON.stringify(rust)).toMatchObject({ ok: true });
    expect(fromGodot, JSON.stringify(fromGodot)).toMatchObject({ ok: true });
    if(!rust.ok || !fromGodot.ok) return;
    // Godot's JSON.parse_string read the lock as floats; the extension sent
    // whole numbers as integers, so both machines validated the same lock.
    expect(canonicalJSONStringify(fromGodot.finalSelection)).toBe(canonicalJSONStringify(rust.finalSelection));
    const results = fromGodot.downloadResults as Record<string, Record<string, { origin: string, folder: string }>>;
    expect(results.character.mage.origin).toBe("downloaded");
    expect(existsSync(join(results.character.mage.folder, "mage.json"))).toBe(true);
  }, 120_000);
});
