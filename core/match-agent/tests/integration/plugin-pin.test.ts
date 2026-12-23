import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { createServer, Server } from "node:http";
import { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SIGNATURE_ASYMMETRIC } from "@roster-lock/utils";
import { resetPinnedManifestCache } from "@roster-lock/plugin-runtime";
import { RosterLockV1Config } from "@roster-lock/types";
import {
  RelayHarness, CONFORMANCE_CONFIG, generateMachineDef, registerMatchmaker, createRoom, MachineDef,
} from "@roster-lock/relay-conformance";
import { exchangeAndDownloadSelections } from "../../src/handle-room/version-1/room-handler-bridge/exchange-and-download-selections";
import { PluginPinOptions } from "../../src/handle-room/version-1/plugin-pin";
import { ProgressListeners } from "../../src/handle-room/version-1/room-handler-bridge/steps";
import { FakeFolderDB } from "./helpers/fakeFolderDB";
import { FakePluginManager } from "./helpers/fakePluginRuntime";
import { createSingleHostHarness } from "./helpers/relayHarness";
import { startTestServer, TestServer, errorBody } from "./helpers/server";
import { makeTempFolder, cleanupFolder } from "./helpers/piece";

const PINNED = "1111111111111111111111111111111111111111";
const REVOKED = "2222222222222222222222222222222222222222";

// A stand-in for the official repo's raw files: /<ref>/plugin-manifest.json.
const MANIFESTS: Record<string, unknown> = {
  [PINNED]: { plugins: { "@roster-lock/untrusted-lua": { version: "1.1.0" }, "@roster-lock/dl-protocol-http": { version: "1.0.0" } } },
  [REVOKED]: { plugins: { "@roster-lock/untrusted-lua": { version: "1.0.3" } } },
  main: {
    plugins: { "@roster-lock/untrusted-lua": { version: "1.1.0" }, "@roster-lock/dl-protocol-http": { version: "1.0.0" } },
    revoked: { "@roster-lock/untrusted-lua": ["<1.1.0"] },
  },
};

function startServer(handler: (url: string) => { status: number, body?: unknown }): Promise<{ server: Server, url: string }> {
  const server = createServer((req, res) => {
    const { status, body } = handler(req.url!);
    res.writeHead(status, { "Content-Type": "application/json" }).end(body === undefined ? "" : JSON.stringify(body));
  });
  return new Promise((resolve) => server.listen(0, () => resolve({
    server, url: `http://localhost:${(server.address() as AddressInfo).port}`,
  })));
}

const EMPTY_LOCK_CONFIG: RosterLockV1Config = {
  configIdentity: { namespace: "roster-lock", purpose: "lock", version: 1 },
  author: "plugin-pin", title: "plugin-pin", version: "1.0.0",
  engine: { name: "conformance-engine", version: "1.0.0", pieceDefinitions: {} },
  rosters: {},
  selection: { piece: {}, globalValidation: [], scriptDictionary: {} },
  pieceMeta: {},
};

let repo: { server: Server, url: string };
let installs: Array<string>;
let pluginDir: string;
const pluginPin = (): PluginPinOptions => ({ repoUrl: repo.url, install: async (_dir, spec) => { installs.push(spec); } });

beforeAll(async () => {
  repo = await startServer((url) => {
    const ref = url.split("/")[1];
    return ref in MANIFESTS ? { status: 200, body: MANIFESTS[ref] } : { status: 404 };
  });
});
afterAll(() => new Promise<void>((resolve) => repo.server.close(() => resolve())));
beforeEach(async () => {
  installs = [];
  resetPinnedManifestCache();
  pluginDir = await mkdtemp(join(tmpdir(), "plugin-pin-"));
  return () => rm(pluginDir, { recursive: true, force: true });
});

describe("POST /v1/plugins/sync-relay", () => {
  let agent: TestServer;
  let folder: string;
  let relay: { server: Server, url: string };
  let relayPin: { status: number, body?: unknown };

  beforeAll(async () => {
    folder = await makeTempFolder();
    agent = await startTestServer(folder, undefined, folder);
    relay = await startServer((url) => url === "/api/v1/plugin-manifest" ? relayPin : { status: 404 });
  });
  afterAll(async () => {
    await agent.close();
    await new Promise<void>((resolve) => relay.server.close(() => resolve()));
    await cleanupFolder(folder);
  });
  beforeEach(() => { agent.env.pluginPin = pluginPin(); });

  function syncRelay(body: unknown){
    return fetch(`${agent.httpUrl}/v1/plugins/sync-relay`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${agent.authCode}` },
      body: JSON.stringify(body),
    });
  }

  it("installs the exact plugin versions the relay pins", async () => {
    relayPin = { status: 200, body: { commit: PINNED } };
    const res = await syncRelay({ relayUrl: relay.url });
    expect(res.status).toBe(200);
    const body = await res.json() as { commit: string, installed: Array<{ package: string }> };
    expect(body.commit).toBe(PINNED);
    expect(installs.sort()).toEqual(["@roster-lock/dl-protocol-http@1.0.0", "@roster-lock/untrusted-lua@1.1.0"]);
  });

  it("does nothing when the relay doesn't pin, or predates pinning", async () => {
    relayPin = { status: 200, body: { commit: null } };
    expect(await (await syncRelay({ relayUrl: relay.url })).json()).toEqual({ commit: null, installed: [] });
    relayPin = { status: 404 };
    expect(await (await syncRelay({ relayUrl: relay.url })).json()).toEqual({ commit: null, installed: [] });
    expect(installs).toEqual([]);
  });

  it("refuses a pin to a revoked version and a malformed pin, installing nothing", async () => {
    relayPin = { status: 200, body: { commit: REVOKED } };
    expect((await syncRelay({ relayUrl: relay.url })).status).toBeGreaterThanOrEqual(400);
    relayPin = { status: 200, body: { commit: "main" } };
    expect((await syncRelay({ relayUrl: relay.url })).status).toBeGreaterThanOrEqual(400);
    expect(installs).toEqual([]);
  });

  it("400s without a relay URL", async () => {
    const res = await syncRelay({});
    expect(res.status).toBe(400);
    expect((await errorBody(res)).error).toBe("Bad Form");
  });
});

describe("a room on a relay that pins plugins", () => {
  let harness: RelayHarness;
  let baseUrl: string;

  async function startRelay(commit: string){
    harness = createSingleHostHarness();
    ({ baseUrl } = await harness.start({ ...CONFORMANCE_CONFIG, pluginManifestCommit: commit }));
  }
  afterAll(async () => { await harness?.stop(); });

  async function newRoom(machines: Array<MachineDef>){
    const loginRes = await fetch(`${baseUrl}/api/v1/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(CONFORMANCE_CONFIG.initialAdmin),
    });
    const { token } = await loginRes.json() as { token: string };
    const matchmaker = await registerMatchmaker(baseUrl, token, `plugin-pin-${Math.random().toString(36).slice(2)}`);
    return createRoom(baseUrl, matchmaker, machines);
  }

  async function joinRoom(
    roomId: string, machine: MachineDef, machinePluginDir = pluginDir, listeners: ProgressListeners = {},
    pin: PluginPinOptions = pluginPin(),
  ){
    const timestamp = Date.now();
    const signature = await SIGNATURE_ASYMMETRIC.createSignature(machine.keys.privateSigningKey, {
      service: "room-ws", roomId, publicKey: machine.keys.publicVerificationKey, timestamp,
    });
    const pluginManager = new FakePluginManager();
    Object.defineProperty(pluginManager, "pluginDir", { value: machinePluginDir });
    return exchangeAndDownloadSelections(new FakeFolderDB(), pluginManager as any, {
      relay: { url: baseUrl, roomId },
      machine: { timestamp, publicKey: machine.keys.publicVerificationKey, signature },
      rosterConfig: EMPTY_LOCK_CONFIG,
      playerSelections: { 0: {} },
    }, listeners, undefined, pin);
  }

  // What `listen`'s startup sync would have left behind.
  async function installedPlugins(dir: string, versions: Record<string, string>){
    await writeFile(join(dir, "plugins.json"), JSON.stringify({
      plugins: Object.entries(versions).map(([name, version]) => ({ package: name, version, type: "dl-protocol", priority: 0 })),
    }));
  }
  const PINNED_VERSIONS = { "@roster-lock/untrusted-lua": "1.1.0", "@roster-lock/dl-protocol-http": "1.0.0" };

  it("runs the room when the installed plugins match the room's pin, installing nothing", async () => {
    await startRelay(PINNED);
    await installedPlugins(pluginDir, PINNED_VERSIONS);
    const machines = [await generateMachineDef("pin-a", "A"), await generateMachineDef("pin-b", "B")];
    const roomId = await newRoom(machines);
    const results = await Promise.all(machines.map((machine) => joinRoom(roomId, machine)));
    for(const result of results) expect(result.finalSelection).toEqual({});
    expect(installs).toEqual([]);
    await harness.stop();
  }, 60_000);

  it("fails the room for everyone when one machine's plugins are out of date, without installing", async () => {
    await startRelay(PINNED);
    await installedPlugins(pluginDir, PINNED_VERSIONS);
    const staleDir = await mkdtemp(join(tmpdir(), "plugin-pin-stale-"));
    try {
      await installedPlugins(staleDir, { "@roster-lock/untrusted-lua": "1.0.9" });
      const [upToDate, stale] = [await generateMachineDef("old-a", "A"), await generateMachineDef("old-b", "B")];
      const roomId = await newRoom([upToDate, stale]);
      const reported: Array<unknown> = [];
      const [upToDateResult, staleResult] = await Promise.allSettled([
        joinRoom(roomId, upToDate),
        joinRoom(roomId, stale, staleDir, { onPluginsOutOfDate: (m) => reported.push(m) }),
      ]);

      // Both machines are told the room failed, with the stale machine's reason.
      expect(staleResult.status).toBe("rejected");
      expect(reported).toEqual([[
        { package: "@roster-lock/untrusted-lua", installedVersion: "1.0.9", pinnedVersion: "1.1.0" },
        { package: "@roster-lock/dl-protocol-http", installedVersion: null, pinnedVersion: "1.0.0" },
      ]]);
      // The relay was told why, so the other machine sees the real reason.
      expect(upToDateResult.status).toBe("rejected");
      expect(String((upToDateResult as PromiseRejectedResult).reason?.message ?? (upToDateResult as PromiseRejectedResult).reason))
        .toMatch(/Plugins out of date/);
      expect(installs).toEqual([]);
    } finally {
      await rm(staleDir, { recursive: true, force: true });
      await harness.stop();
    }
  }, 60_000);

  it("skips the check when skipRoomCheck is set (ROSTER_LOCK_SKIP_ROOM_PLUGIN_CHECK), running the room on mismatched plugins", async () => {
    await startRelay(PINNED);
    await installedPlugins(pluginDir, { "@roster-lock/untrusted-lua": "9.9.9" });
    const machines = [await generateMachineDef("skip-a", "A"), await generateMachineDef("skip-b", "B")];
    const roomId = await newRoom(machines);
    const skipPin = { ...pluginPin(), skipRoomCheck: true };
    const results = await Promise.all(machines.map((machine) => joinRoom(roomId, machine, pluginDir, {}, skipPin)));
    for(const result of results) expect(result.finalSelection).toEqual({});
    expect(installs).toEqual([]);
    await harness.stop();
  }, 60_000);

  it("refuses to join when the room pins a revoked version", async () => {
    await startRelay(REVOKED);
    const machines = [await generateMachineDef("rev-a", "A"), await generateMachineDef("rev-b", "B")];
    const roomId = await newRoom(machines);
    const results = await Promise.allSettled(machines.map((machine) => joinRoom(roomId, machine)));
    for(const result of results){
      expect(result.status).toBe("rejected");
      // The room fails with the machine's error response, relayed to both.
      const reason = (result as PromiseRejectedResult).reason;
      expect(String(reason?.message ?? reason)).toMatch(/has been revoked/);
    }
    expect(installs).toEqual([]);
  }, 60_000);
});
