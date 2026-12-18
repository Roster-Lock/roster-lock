import { describe, it, expect } from "vitest";
import { SIGNATURE, SymmetricSignatureKey, canonicalJSONStringify } from "@roster-lock/utils";
import { ROOM_WEBHOOK_KEY } from "@roster-lock/room-utils";
import app from "../src/index";

// What the matchmaker and this coordinator share. relay-server only ever
// gets a per-room key derived from it, and signs webhooks with that.
const API_KEY = SIGNATURE.SYMMETRIC.generateKey();

function fakeEnv(){
  const calls: Array<{ url: string, body: any }> = [];
  const stub = {
    fetch: async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(init.body as string) });
      return new Response(null, { status: 200 });
    },
  };
  const env = {
    COORDINATOR_API_KEY: API_KEY,
    RENDEZVOUS_ROOM: { idFromName: (name: string) => name, get: () => stub },
  };
  return { env, calls };
}

function roomBody(overrides: Record<string, unknown> = {}){
  return {
    matchmakerId: "matchmaker-1",
    roomId: "room-1",
    rosterConfigHash: "roster-hash",
    machines: [
      { machineId: "a", publicKey: "pk-a", displayName: "A", playerCount: 1 },
      { machineId: "b", publicKey: "pk-b", displayName: "B", playerCount: 1 },
    ],
    webhookKeyNonce: "nonce-0123456789abcdef",
    // As relays send it (see core/types RoomConfig).
    pluginManifestCommit: null,
    timestamp: Date.now(),
    ...overrides,
  };
}

// The key the matchmaker would hand relay-server for this room.
function roomKeyFor(body: ReturnType<typeof roomBody>, apiKey: SymmetricSignatureKey = API_KEY){
  return ROOM_WEBHOOK_KEY.derive(apiKey, {
    nonce: body.webhookKeyNonce, rosterConfigHash: body.rosterConfigHash, machines: body.machines,
  });
}

async function post(env: object, path: string, body: object, signingKey: SymmetricSignatureKey){
  const signature = await SIGNATURE.SYMMETRIC.createSignature(signingKey, canonicalJSONStringify(body));
  return app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-signature": signature },
    body: JSON.stringify(body),
  }, env);
}

describe("POST /webhook/room-complete", () => {
  it("accepts a webhook signed with the room's derived key and opens the room", async () => {
    const { env, calls } = fakeEnv();
    const body = roomBody();
    const res = await post(env, "/webhook/room-complete", body, await roomKeyFor(body));
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain("/machines?roomId=room-1");
    expect(calls[0].body.machines.map((m: { machineId: string }) => m.machineId)).toEqual(["a", "b"]);
  });

  it("rejects a webhook signed with another room's key", async () => {
    const { env, calls } = fakeEnv();
    const otherRoomKey = await roomKeyFor(roomBody({ webhookKeyNonce: "some-other-nonce-0123" }));
    const res = await post(env, "/webhook/room-complete", roomBody(), otherRoomKey);
    expect(res.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("rejects a webhook whose machines were swapped after the key was derived", async () => {
    const { env } = fakeEnv();
    const key = await roomKeyFor(roomBody());
    const tampered = roomBody({ machines: [{ machineId: "a", publicKey: "pk-evil", displayName: "A", playerCount: 1 }] });
    expect((await post(env, "/webhook/room-complete", tampered, key)).status).toBe(401);
  });

  it("rejects a webhook signed under a different matchmaker's api key", async () => {
    const { env } = fakeEnv();
    const body = roomBody();
    const res = await post(env, "/webhook/room-complete", body, await roomKeyFor(body, SIGNATURE.SYMMETRIC.generateKey()));
    expect(res.status).toBe(401);
  });

  it("rejects a stale webhook", async () => {
    const { env } = fakeEnv();
    const body = roomBody({ timestamp: Date.now() - 5 * 60 * 1000 });
    expect((await post(env, "/webhook/room-complete", body, await roomKeyFor(body))).status).toBe(400);
  });

  it("rejects a body without the key nonce", async () => {
    const { env } = fakeEnv();
    const { webhookKeyNonce: _nonce, ...body } = roomBody();
    expect((await post(env, "/webhook/room-complete", body, API_KEY)).status).toBe(400);
  });
});

describe("POST /webhook/room-failure", () => {
  it("accepts the relay's failedMachine/failedReason body and fails the room", async () => {
    const { env, calls } = fakeEnv();
    const body = { ...roomBody(), failedMachine: "b", failedReason: "timeout" };
    const res = await post(env, "/webhook/room-failure", body, await roomKeyFor(body));
    expect(res.status).toBe(200);
    expect(calls[0].url).toContain("/failure?roomId=room-1");
    expect(calls[0].body).toEqual({ reason: "timeout" });
  });
});
