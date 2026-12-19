// Room protocol checks (docs/v2/room-protocol-v1.md sections 4-6): the suite
// plays the relay and a second machine ("B"), and drives the adapter's
// machine ("A") through rooms - the happy path and each way a room can go
// wrong. These check against the protocol, not against another
// implementation's output.

import type { describe, it, expect } from "vitest";
import { ENCRYPT_SYMMETRIC, canonicalJSONStringify } from "@roster-lock/utils";
import { AdapterClient } from "./adapter-client.js";
import { AdapterOps, RoomEventOut } from "./adapter-protocol.js";
import { TS_IMPLEMENTATION } from "./ts-implementation.js";
import { makeLock, HERO, MAGE, stage } from "./cases.js";

type Api = { describe: typeof describe, it: typeof it, expect: typeof expect };
type Frame = { messageType: string, id?: string, path?: string, value?: unknown, valueType?: string };

const PK_A = "a1".repeat(32);
const PK_B = "b2".repeat(32);
const SELECTIONS_A = { "0": { character: [HERO], stage: [stage("beach")] } };
const PAYLOAD_B = { selections: { "0": { character: [MAGE], stage: [stage("forest")] } }, randomSeed: "0f".repeat(16) };
const MACHINES = [{ publicKey: PK_A, playerCount: 1 }, { publicKey: PK_B, playerCount: 1 }];

let sessionCount = 0;

// The relay's side of one room, talking to the adapter's machine.
class Relay {
  readonly session = `room-${++sessionCount}`;
  now = 1_000_000;
  events: Array<RoomEventOut> = [];
  sent: Array<Frame> = [];
  private nextId = 1;

  constructor(private client: AdapterClient){}

  private record(step: AdapterOps["roomFrame"]["output"]){
    this.events.push(...step.events);
    const frames = step.outgoing.map((text) => JSON.parse(text) as Frame);
    this.sent.push(...frames);
    return frames;
  }

  async open(overrides: Partial<AdapterOps["roomOpen"]["input"]> = {}){
    const result = await this.client.call("roomOpen", {
      session: this.session, machines: MACHINES, ownPublicKey: PK_A, playerSelections: SELECTIONS_A,
      config: makeLock(), gameControlled: {}, nowMs: this.now, ...overrides,
    });
    if(!result.ok) throw new Error(`roomOpen failed: ${result.error}`);
    return this.record(result.output);
  }

  async frame(message: Frame){
    const result = await this.client.call("roomFrame", { session: this.session, frame: JSON.stringify(message), nowMs: this.now });
    if(!result.ok) throw new Error(`roomFrame failed: ${result.error}`);
    return this.record(result.output);
  }

  // Sends a request and returns the machine's response to it.
  async request(path: string, value: unknown = {}){
    const id = `relay-${this.nextId++}`;
    const frames = await this.frame({ messageType: "request", id, path, value });
    const response = frames.find((f) => f.messageType === "response" && f.id === id);
    if(!response) throw new Error(`no response to ${path}; sent ${JSON.stringify(frames)}`);
    return response;
  }

  event(path: string, value: unknown){
    return this.frame({ messageType: "event", path, value });
  }

  async tick(ms: number){
    this.now += ms;
    const result = await this.client.call("roomTick", { session: this.session, nowMs: this.now });
    if(!result.ok) throw new Error(`roomTick failed: ${result.error}`);
    return this.record(result.output);
  }
}

async function machineB(){
  const key = ENCRYPT_SYMMETRIC.generateKey();
  return { key, commit: await ENCRYPT_SYMMETRIC.encryptValue(key, PAYLOAD_B) };
}

const result = (frame: Frame) => (frame.valueType === "result" ? frame.value : undefined);

export function registerRoomChecks(
  api: Api,
  context: { client: () => AdapterClient, supports: (op: string) => boolean },
){
  const { describe, it, expect } = api;

  // Every room starts with plugin-check (section 5.0); `pluginCheck: false`
  // leaves it to the check itself.
  function check(name: string, body: (relay: Relay) => Promise<void>, { pluginCheck = true } = {}){
    it(name, async (ctx) => {
      if(!context.supports("roomOpen")) ctx.skip("adapter doesn't implement the room ops");
      const relay = new Relay(context.client());
      await relay.open();
      if(pluginCheck) expect(result(await relay.request("plugin-check", { pluginManifestCommit: null }))).toBe("ok");
      await body(relay);
    });
  }

  // Runs the commit and reveal steps; returns what the next steps need.
  async function revealBoth(relay: Relay){
    const b = await machineB();
    const commitA = result(await relay.request("user-selection")) as string;
    const keyA = result(await relay.request("all-selection-for-user-decryption", { [PK_A]: commitA, [PK_B]: b.commit })) as string;
    return { b, commitA, keyA };
  }

  describe("room protocol (sections 4-6)", () => {
    check("runs a two-machine room to completion", async (relay) => {
      const { b, commitA, keyA } = await revealBoth(relay);
      expect(commitA).toMatch(/^[0-9a-f]{24}:[0-9a-f]+:[0-9a-f]{64}$/);
      expect(keyA).toMatch(/^[0-9a-f]{64}$/);

      // The commit is this machine's selections and a fresh seed, under its key.
      const payloadA = await ENCRYPT_SYMMETRIC.decryptValue(keyA as never, commitA) as typeof PAYLOAD_B;
      expect(payloadA.selections).toEqual(SELECTIONS_A);
      expect(payloadA.randomSeed).toMatch(/^[0-9a-f]{32}$/);

      const final = await relay.request("all-decryption-for-user-final", { [PK_A]: keyA, [PK_B]: b.key });
      const expected = await TS_IMPLEMENTATION.runSelection({
        config: makeLock(), gameControlled: {},
        userInputs: {
          [`${PK_A}:0`]: { userSelection: SELECTIONS_A["0"], randomSeed: payloadA.randomSeed },
          [`${PK_B}:0`]: { userSelection: PAYLOAD_B.selections["0"], randomSeed: PAYLOAD_B.randomSeed },
        },
      });
      expect(final.valueType, JSON.stringify(final.value)).toBe("result");
      expect(canonicalJSONStringify(final.value)).toBe(canonicalJSONStringify(expected));

      expect(result(await relay.request("user-download"))).toBe("ok");
      expect(relay.sent).toContainEqual({ messageType: "event", path: "download-progress", value: { type: "download-all-complete" } });

      await relay.event("all-download", {});
      const completed = relay.events.find((e) => e.type === "completed");
      expect(completed && canonicalJSONStringify(completed.finalSelection)).toBe(canonicalJSONStringify(expected));
      expect(relay.events.filter((e) => e.type === "phase").map((e) => (e as { phase: string }).phase)).toEqual([
        "user-selection", "all-selection-for-user-decryption", "all-decryption-for-user-final", "user-download", "all-download", "ended",
      ]);
    });

    check("answers ping in every phase", async (relay) => {
      expect(result(await relay.request("ping", "ping"))).toBe("pong");
      await revealBoth(relay);
      expect(result(await relay.request("ping", {}))).toBe("pong");
    });

    check("rejects requests out of order, and repeats", async (relay) => {
      expect((await relay.request("all-selection-for-user-decryption", {})).valueType).toBe("error");
      expect((await relay.request("user-download")).valueType).toBe("error");
      expect((await relay.request("user-selection")).valueType).toBe("result");
      expect((await relay.request("user-selection")).valueType).toBe("error");
    });

    check("answers plugin-check with \"ok\", whatever the pin, and only first", async (relay) => {
      expect(result(await relay.request("plugin-check", { pluginManifestCommit: "1".repeat(40) }))).toBe("ok");
      expect((await relay.request("plugin-check", { pluginManifestCommit: null })).valueType).toBe("error");
      expect((await relay.request("user-selection")).valueType).toBe("result");
    }, { pluginCheck: false });

    check("lets a relay skip plugin-check, but not run it after user-selection", async (relay) => {
      expect((await relay.request("user-selection")).valueType).toBe("result");
      expect((await relay.request("plugin-check", { pluginManifestCommit: null })).valueType).toBe("error");
    }, { pluginCheck: false });

    check("rejects an unknown request", async (relay) => {
      expect((await relay.request("not-a-step")).valueType).toBe("error");
    });

    check("rejects commits that don't name exactly the room's machines", async (relay) => {
      const commitA = result(await relay.request("user-selection")) as string;
      expect((await relay.request("all-selection-for-user-decryption", { [PK_A]: commitA })).valueType).toBe("error");
      expect((await relay.request("all-selection-for-user-decryption", { [PK_A]: commitA, ["c3".repeat(32)]: "x" })).valueType).toBe("error");
    });

    check("rejects a key that doesn't open its machine's commit", async (relay) => {
      const { keyA } = await revealBoth(relay);
      const response = await relay.request("all-decryption-for-user-final", { [PK_A]: keyA, [PK_B]: ENCRYPT_SYMMETRIC.generateKey() });
      expect(response.valueType).toBe("error");
    });

    for(const [name, selections] of [
      ["more players than it declared", { "0": PAYLOAD_B.selections["0"], "1": PAYLOAD_B.selections["0"] }],
      ["player indexes that aren't 0..n-1", { "1": PAYLOAD_B.selections["0"] }],
    ] as const){
      check(`rejects a machine whose payload has ${name}`, async (relay) => {
        const key = ENCRYPT_SYMMETRIC.generateKey();
        const commitB = await ENCRYPT_SYMMETRIC.encryptValue(key, { ...PAYLOAD_B, selections });
        const commitA = result(await relay.request("user-selection")) as string;
        const keyA = result(await relay.request("all-selection-for-user-decryption", { [PK_A]: commitA, [PK_B]: commitB }));
        expect((await relay.request("all-decryption-for-user-final", { [PK_A]: keyA, [PK_B]: key })).valueType).toBe("error");
      });
    }

    check("reports a selection that breaks the lock as an error response", async (relay) => {
      const key = ENCRYPT_SYMMETRIC.generateKey();
      const banned = { ...PAYLOAD_B, selections: { "0": { character: [MAGE], stage: [stage("cave")] } } };
      const commitB = await ENCRYPT_SYMMETRIC.encryptValue(key, banned);
      const commitA = result(await relay.request("user-selection")) as string;
      const keyA = result(await relay.request("all-selection-for-user-decryption", { [PK_A]: commitA, [PK_B]: commitB }));
      const response = await relay.request("all-decryption-for-user-final", { [PK_A]: keyA, [PK_B]: key });
      expect(response.valueType).toBe("error");
      expect(String(response.value)).toMatch(/Banned piece cave/);
    });

    check("fails the room when the relay sends an error event", async (relay) => {
      await relay.event("error", "Machine left early");
      expect(relay.events).toContainEqual({ type: "failed", reason: "Machine left early" });
    });

    check("fails the room after 30s without hearing from the relay, telling the relay why", async (relay) => {
      await relay.tick(29_000);
      expect(relay.events.some((e) => e.type === "failed")).toBe(false);
      await relay.tick(2_000);
      expect(relay.events).toContainEqual({ type: "failed", reason: "Heartbeat Timeout" });
      expect(relay.sent).toContainEqual({ messageType: "event", path: "error", value: "Heartbeat Timeout" });
    });

    check("any frame from the relay resets the 30s heartbeat", async (relay) => {
      await relay.tick(20_000);
      await relay.request("ping", "ping");
      await relay.tick(20_000);
      expect(relay.events.some((e) => e.type === "failed")).toBe(false);
    });

    check("passes on valid peer download progress and drops malformed or foreign updates", async (relay) => {
      const update = { type: "download-progress", pieceType: "stage", pieceVersions: { logic: "l", media: "m" }, progress: 0.5, publicKey: PK_B };
      await relay.event("download-progress", update);
      await relay.event("download-progress", { ...update, publicKey: "c3".repeat(32) });
      await relay.event("download-progress", { type: "download-progress", publicKey: PK_B });
      expect(relay.events.filter((e) => e.type === "peerDownload")).toEqual([{ type: "peerDownload", update }]);
      expect(relay.events.some((e) => e.type === "failed")).toBe(false);
    });
  });
}
