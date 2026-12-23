import { createServer } from "http";
import { AddressInfo } from "net";
import { MessageBridge, SIGNATURE_ASYMMETRIC, createShaFromJSON, AsymmetricSignatureKeyPair, SymmetricSignatureKey } from "@roster-lock/utils";
import { ROOM_WEBHOOK_KEY } from "@roster-lock/room-utils";
import { RoomCoordinator } from "@roster-lock/types";

// The coordinator a matchmaker delegates a room to, as the matchmaker knows
// it: webhook URLs plus the long-lived api key the two share. createRoom
// turns it into the RoomCoordinator the relay sees (a per-room derived key,
// never the api key).
export type DelegatedCoordinator = {
  successWebhookUrl: string;
  failureWebhookUrl?: string;
  apiKey: SymmetricSignatureKey;
};

export type MachineDef = {
  machineId: string;
  displayName: string;
  playerCount: number;
  keys: AsymmetricSignatureKeyPair;
};

export async function generateMachineDef(machineId: string, displayName: string): Promise<MachineDef> {
  return { machineId, displayName, playerCount: 1, keys: await SIGNATURE_ASYMMETRIC.generateKeyPair() };
}

// A deliberately dumb "honest" protocol responder - it does none of a real
// match-agent client's actual selection/encryption/download work, just
// returns fixed, validly-shaped values at each step. Both relay
// implementations only ever relay these payloads between machines (see
// single-host's room/steps.ts and cloudflare's durable-objects/bridge/*),
// never inspect their contents, so this is enough to prove the relay drives
// the room protocol correctly without pulling in match-agent's real stack.
const AGREED_FINAL_SELECTION = { selection: "conformance-agreed-final-value" };

export function wireHonestMachine(
  bridge: MessageBridge, publicKey: string, onPluginCheck?: (value: unknown) => void,
) {
  bridge.onRequest("ping", () => "pong");
  bridge.onRequest("plugin-check", (value) => {
    onPluginCheck?.(value);
    return "ok";
  });
  bridge.onRequest("user-selection", () => `commit-${publicKey}`);
  bridge.onRequest("all-selection-for-user-decryption", () => `reveal-${publicKey}`);
  bridge.onRequest("all-decryption-for-user-final", () => AGREED_FINAL_SELECTION);
  bridge.onRequest("user-download", () => "ok");
}

export function waitForBridgeEvent<T = unknown>(bridge: MessageBridge, path: string): Promise<T> {
  return new Promise((resolve) => bridge.onEvent(path, (data: T) => resolve(data)));
}

export async function registerMatchmaker(
  baseUrl: string, adminToken: string, name: string,
): Promise<AsymmetricSignatureKeyPair> {
  const keys = await SIGNATURE_ASYMMETRIC.generateKeyPair();
  const res = await fetch(`${baseUrl}/api/v1/matchmaker`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ name, publicKey: keys.publicVerificationKey }),
  });
  if (!res.ok) throw new Error(`Failed to register matchmaker: ${res.status} ${await res.text()}`);
  return keys;
}

export async function createRoom(
  baseUrl: string,
  matchmakerKeys: AsymmetricSignatureKeyPair,
  machines: Array<MachineDef>,
  delegated: DelegatedCoordinator | false = false,
): Promise<string> {
  // room_stats bookkeeping on both implementations reads rosterConfig.engine
  // .name/.version unconditionally (see room.ts's room_stats INSERT) - an
  // empty rosterConfig throws there before a response is ever sent.
  const rosterConfig = { engine: { name: "conformance-engine", version: "1.0.0" }, rosters: {} };
  const rosterConfigHash = await createShaFromJSON(rosterConfig);
  const machinesBody = machines.map(({ machineId, displayName, playerCount, keys }) => ({
    machineId, displayName, playerCount, publicKey: keys.publicVerificationKey,
  }));
  let coordinator: RoomCoordinator | false = false;
  if (delegated) {
    const webhookKeyNonce = ROOM_WEBHOOK_KEY.generateNonce();
    coordinator = {
      successWebhookUrl: delegated.successWebhookUrl,
      failureWebhookUrl: delegated.failureWebhookUrl,
      webhookKey: await ROOM_WEBHOOK_KEY.derive(delegated.apiKey, {
        nonce: webhookKeyNonce, rosterConfigHash, machines: machinesBody,
      }),
      webhookKeyNonce,
    };
  }

  const signature = await SIGNATURE_ASYMMETRIC.createSignature(matchmakerKeys.privateSigningKey, {
    service: "create-room",
    publicKey: matchmakerKeys.publicVerificationKey,
    rosterConfigHash,
    machines: machinesBody,
    coordinator,
  });

  const res = await fetch(`${baseUrl}/api/v1/room`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      rosterConfig, rosterConfigHash, machines: machinesBody, coordinator,
      publicKey: matchmakerKeys.publicVerificationKey, signature,
    }),
  });
  if (!res.ok) throw new Error(`Failed to create room: ${res.status} ${await res.text()}`);
  const { roomId } = await res.json() as { roomId: string };
  return roomId;
}

// The signed query a machine authenticates with on the room routes
// (WebSocket, /machines, /plugin-manifest).
export async function machineAuthParams(roomId: string, machine: MachineDef): Promise<URLSearchParams> {
  const timestamp = Date.now();
  const signature = await SIGNATURE_ASYMMETRIC.createSignature(machine.keys.privateSigningKey, {
    service: "room-ws",
    roomId,
    publicKey: machine.keys.publicVerificationKey,
    timestamp,
  });
  return new URLSearchParams({
    room: roomId, t: String(timestamp), pk: machine.keys.publicVerificationKey, sig: signature,
  });
}

export async function connectMachineSocket(
  baseUrl: string, roomId: string, machine: MachineDef, onPluginCheck?: (value: unknown) => void,
): Promise<{ ws: WebSocket; bridge: MessageBridge }> {
  const wsUrl = new URL(`${baseUrl}/api/v1/room/${roomId}`);
  wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
  wsUrl.search = (await machineAuthParams(roomId, machine)).toString();

  // Passed as a string, not the URL object: @cloudflare/workers-types
  // narrows the ambient WebSocket constructor's param type to string-only,
  // and this module gets type-checked under that global augmentation too
  // when cloudflare's own tests import it.
  const ws = new WebSocket(wsUrl.toString());

  // Bridge, listener, and honest-machine handlers all wired *before*
  // awaiting "open": the relay starts the room (and can fire its first
  // "ping"/step request) the instant every machine's socket is open on its
  // end, which can race a caller that waits for all N of *our*
  // connectMachineSocket calls to resolve before wiring any handlers - one
  // socket opening first must already be ready to answer.
  const bridge = new MessageBridge((message) => ws.send(JSON.stringify(message)));
  ws.addEventListener("message", (event) => {
    void bridge.handleMessage(JSON.parse(event.data.toString()));
  });
  wireHonestMachine(bridge, machine.keys.publicVerificationKey, onPluginCheck);

  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error(`WebSocket connection to ${wsUrl} failed`)), { once: true });
  });

  return { ws, bridge };
}

export function waitForSocketClose(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    ws.addEventListener("close", (event) => resolve({ code: event.code, reason: event.reason }), { once: true });
  });
}

export type ReceivedWebhook = { path: string; rawBody: string; signature: string | undefined; signatureValid: boolean };

// A stand-in game coordinator: an HTTP server on 127.0.0.1 that records every
// webhook the relay POSTs to it, checking each one's X-Signature against the
// room key it re-derives from the api key it shares with the matchmaker.
export async function startFakeCoordinator(apiKey: SymmetricSignatureKey): Promise<{
  coordinator: DelegatedCoordinator;
  nextWebhook: () => Promise<ReceivedWebhook>;
  close: () => Promise<void>;
}> {
  const received: Array<ReceivedWebhook> = [];
  const waiters: Array<(webhook: ReceivedWebhook) => void> = [];
  const server = createServer((req, res) => {
    const chunks: Array<Buffer> = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      const rawBody = Buffer.concat(chunks).toString("utf-8");
      const signature = req.headers["x-signature"] as string | undefined;
      let signatureValid = false;
      try {
        signatureValid = !!signature && await ROOM_WEBHOOK_KEY.verifyWebhook(apiKey, JSON.parse(rawBody), signature);
      } catch {
        signatureValid = false;
      }
      const webhook = { path: req.url || "", rawBody, signature, signatureValid };
      const waiter = waiters.shift();
      if (waiter) waiter(webhook); else received.push(webhook);
      res.writeHead(200);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    coordinator: {
      successWebhookUrl: `http://127.0.0.1:${port}/success`,
      failureWebhookUrl: `http://127.0.0.1:${port}/failure`,
      apiKey,
    },
    nextWebhook: () => {
      const webhook = received.shift();
      if (webhook) return Promise.resolve(webhook);
      return new Promise((resolve) => waiters.push(resolve));
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
