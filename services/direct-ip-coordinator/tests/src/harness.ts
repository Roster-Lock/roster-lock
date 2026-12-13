import { createServer as createHttpServer, request as httpRequest, Server as HttpServer } from "node:http";
import { createServer, connect, AddressInfo, Server } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import os, { tmpdir } from "node:os";
import { vi } from "vitest";
import { dirname, join } from "node:path";
import { WebSocketServer, WebSocket as WS, RawData } from "ws";
import { unstable_startWorker } from "wrangler";
import { SIGNATURE, SymmetricSignatureKey, canonicalJSONStringify } from "@roster-lock/utils";
import { ROOM_WEBHOOK_KEY } from "@roster-lock/room-utils";
import { negotiateDirectConnection } from "@roster-lock/direct-ip-coordinator";
import type { HostPreference } from "@roster-lock/direct-ip-coordinator-types";

// The client only exports its functions; types come from them.
export type NegotiatedConnection = Awaited<ReturnType<typeof negotiateDirectConnection>>;
export type ClientConnection = Extract<NegotiatedConnection, { party: "client" }>;

type PrivateKey = Parameters<typeof SIGNATURE.ASYMMETRIC.createSignature>[0];

// ---- the server ----

export type Coordinator = {
  url: URL,
  // Signs /network-check results; its public half, for checking them.
  publicKey: string,
  announceRoom(roomId: string, players: Array<Player>): Promise<void>,
  // Whether the room would still take a connection: false once it has
  // finished (or failed) and deleted itself - its upgrade is refused (404).
  roomIsOpen(roomId: string): Promise<boolean>,
  stop(): Promise<void>,
};

// Runs @roster-lock/direct-ip-coordinator-server's worker locally, the way
// `wrangler dev` does (workerd, real Durable Objects and outbound TCP), with
// a fresh relay-server api key and network-check signing key. No ICE
// servers: the tunnel uses host candidates only, so nothing leaves this
// machine.
export async function startCoordinator(): Promise<Coordinator> {
  const apiKey = SIGNATURE.SYMMETRIC.generateKey();
  const signing = await SIGNATURE.ASYMMETRIC.generateKeyPair();
  const serverDir = dirname(require.resolve("@roster-lock/direct-ip-coordinator-server/package.json"));
  const worker = await unstable_startWorker({
    config: join(serverDir, "wrangler.toml"),
    bindings: {
      COORDINATOR_API_KEY: { type: "plain_text", value: apiKey },
      COORDINATOR_SIGNING_KEY: { type: "plain_text", value: signing.privateSigningKey },
      ICE_SERVERS: { type: "plain_text", value: "" },
    },
    dev: {
      server: { hostname: "127.0.0.1", port: 0 },
      inspector: false,
      watch: false,
      persist: false,
      logLevel: "warn",
    },
  });
  const url = await worker.url;
  return {
    url,
    publicKey: signing.publicVerificationKey,
    // What relay-server does once every player in the room finished
    // downloading: tell the coordinator which machines to expect.
    async announceRoom(roomId, players){
      const body = {
        matchmakerId: "e2e-matchmaker",
        roomId,
        rosterConfigHash: "e2e-roster",
        machines: players.map((player) => ({
          machineId: player.machineId, publicKey: player.publicKey, displayName: player.machineId, playerCount: 1,
        })),
        webhookKeyNonce: ROOM_WEBHOOK_KEY.generateNonce(),
        pluginManifestCommit: null,
        timestamp: Date.now(),
      };
      // The per-room key a matchmaker would hand relay-server, which signs
      // the webhook with it.
      const roomKey = await ROOM_WEBHOOK_KEY.derive(apiKey as SymmetricSignatureKey, {
        nonce: body.webhookKeyNonce, rosterConfigHash: body.rosterConfigHash, machines: body.machines,
      });
      const response = await fetch(new URL("/webhook/room-complete", url), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-signature": await SIGNATURE.SYMMETRIC.createSignature(roomKey, canonicalJSONStringify(body)),
        },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error(`room-complete webhook: ${response.status} ${await response.text()}`);
    },
    roomIsOpen: (roomId) => new Promise((resolve, reject) => {
      const req = httpRequest(new URL(`/rooms/${encodeURIComponent(roomId)}/ws`, url), {
        headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "ZTJlLXJvb20tY2hlY2s=" },
      });
      req.on("upgrade", (_res, socket) => { socket.destroy(); resolve(true); });
      req.on("response", (res) => { res.resume(); resolve(res.statusCode !== 404); });
      req.on("error", reject);
      req.end();
    }),
    stop: () => worker.dispose(),
  };
}

// ---- the players ----

export type Player = {
  machineId: string,
  publicKey: string,
  // The match's port for this machine: held while negotiating, then the
  // game's (the host's listen port, or a tunnel client's local end).
  port: number,
  // Its own temp folder, unless shared to put two players on "one computer".
  rendezvousDir: string,
  negotiate(options: {
    coordinatorUrl: string, roomId: string, localAddresses?: Array<string>, hostPreference?: HostPreference,
  }): Promise<NegotiatedConnection>,
  sign(payload: Record<string, unknown>): Promise<string>,
};

const cleanups: Array<() => Promise<unknown>> = [];

export async function cleanUp(){
  await Promise.allSettled(cleanups.splice(0).map((fn) => fn()));
}

export async function tempDir(){
  const dir = await mkdtemp(join(tmpdir(), "direct-ip-e2e-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// The client reads its LAN addresses from the OS itself. Every player here
// is on this one computer, so its real addresses would make every pair
// "same-network"; instead each test says what the interfaces report (none,
// by default). Only for the call that reads them: negotiateDirectConnection
// reads them synchronously, before its first await, and werift needs the
// real interfaces afterwards for its ICE candidates. (The client's dist is
// CommonJS and looks networkInterfaces up on the os module at call time, so
// a spy on it is enough.)
function withLocalAddresses<T>(addresses: Array<string>, start: () => T): T {
  const spy = vi.spyOn(os, "networkInterfaces").mockReturnValue({
    test0: addresses.map((address) => ({
      address, family: "IPv4", internal: false, netmask: "255.255.255.0", mac: "00:00:00:00:00:00", cidr: `${address}/24`,
    })),
  });
  try {
    return start();
  } finally {
    spy.mockRestore();
  }
}

// A match-agent: its per-match key pair (relay-server would hand it one),
// a free port, and negotiateDirectConnection as GameLauncher calls it.
export async function player(machineId: string, options: { rendezvousDir?: string, signWith?: PrivateKey } = {}): Promise<Player> {
  const keys = await SIGNATURE.ASYMMETRIC.generateKeyPair();
  const rendezvousDir = options.rendezvousDir ?? await tempDir();
  const port = await freePort();
  const sign = (payload: Record<string, unknown>) => SIGNATURE.ASYMMETRIC.createSignature(
    options.signWith ?? keys.privateSigningKey as PrivateKey, payload,
  );
  return {
    machineId, publicKey: keys.publicVerificationKey, port, rendezvousDir, sign,
    async negotiate({ coordinatorUrl, roomId, localAddresses = [], hostPreference = "Willing to Host" }){
      const connection = await withLocalAddresses(localAddresses, () => negotiateDirectConnection({
        coordinatorUrl, roomId, machineId, listenPort: port, hostPreference, sign, rendezvousDir,
        timeoutMs: 45_000,
      }));
      cleanups.push(() => connection.close());
      return connection;
    },
  };
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

let roomCounter = 0;
export function roomId(){
  return `e2e-room-${process.pid}-${Date.now()}-${roomCounter++}`;
}

// ---- the game ----

// Stands in for the game: the host listens on its port (now free, since
// negotiation released it) and echoes; each client dials what it was told
// and checks a round trip actually crosses the connection.
export async function playGame(host: { port: number }, client: { hostIp: string, port: number }): Promise<string> {
  return (await playGameWith(host, [client]))[0];
}

export async function playGameWith(host: { port: number }, clients: Array<{ hostIp: string, port: number }>): Promise<Array<string>> {
  const server: Server = createServer((socket) => socket.pipe(socket));
  await new Promise<void>((resolve) => server.listen(host.port, resolve));
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  return Promise.all(clients.map((client) => roundTrip(client)));
}

function roundTrip(client: { hostIp: string, port: number }): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: client.hostIp, port: client.port });
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("game connection timed out")); }, 15_000);
    let received = "";
    socket.once("connect", () => socket.write("hadouken"));
    socket.on("data", (data) => {
      received += data.toString();
      if (received.length >= "hadouken".length) {
        clearTimeout(timer);
        socket.end();
        resolve(received);
      }
    });
    socket.once("error", (error) => { clearTimeout(timer); reject(error); });
  });
}

// ---- pretending to be somewhere else ----

// A WebSocket proxy in front of the coordinator that rewrites the player's
// CF-Connecting-IP, so the coordinator sees (and probes) `publicIp` instead
// of 127.0.0.1. Use an unroutable address (192.0.2.x, TEST-NET-1) for a
// player nobody on the internet can reach.
export async function behindAddress(coordinator: URL, publicIp: string): Promise<string> {
  const wss = new WebSocketServer({ noServer: true });
  const server: HttpServer = createHttpServer((_req, res) => { res.writeHead(404).end(); });
  server.on("upgrade", (req, socket, head) => {
    const target = new URL(req.url ?? "/", coordinator);
    target.protocol = "ws:";
    const upstream = new WS(target, { headers: { "CF-Connecting-IP": publicIp } });
    wss.handleUpgrade(req, socket, head, (downstream) => {
      const queued: Array<string> = [];
      const text = (data: RawData) => data.toString();
      upstream.on("open", () => { for (const message of queued.splice(0)) upstream.send(message); });
      downstream.on("message", (data) => {
        if (upstream.readyState === WS.OPEN) upstream.send(text(data));
        else queued.push(text(data));
      });
      upstream.on("message", (data) => downstream.send(text(data)));
      const closeCode = (code: number) => (code === 1005 || code === 1006 ? 1000 : code);
      upstream.on("close", (code, reason) => downstream.close(closeCode(code), reason));
      downstream.on("close", (code, reason) => {
        if (upstream.readyState === WS.CONNECTING) upstream.terminate();
        else upstream.close(closeCode(code), reason);
      });
      upstream.on("error", () => downstream.terminate());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => { wss.close(); server.closeAllConnections(); server.close(resolve); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
