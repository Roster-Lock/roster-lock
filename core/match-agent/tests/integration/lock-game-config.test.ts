import { describe, it, expect, afterEach } from "vitest";
import { RosterLockV1Config } from "@roster-lock/types";
import { startTestServer, TestServer, errorBody } from "./helpers/server";
import { makeTempFolder, cleanupFolder } from "./helpers/piece";
import { createFixturePluginDir } from "./helpers/plugin-dir";
import { makeValidLockConfig } from "./helpers/validLockConfig";
import { castRoomRequest } from "../../src/handle-room/version-1/room-handler-bridge/exchange-and-download-selections";

// A lock's gameConfig exists exactly when engine.gameConfigSchema does, and has to match it - a
// rule of the lock itself (core/shared's caster), so every place match-agent takes a lock in
// enforces it: the client's pre-room check (validate-game-config) and the room request
// (castRoomRequest, shared by the room's HTTP and WebSocket entry points).
const PLUGIN_NAME = "@roster-lock/game-launcher-headless";

const SCHEMA = {
  type: "object",
  properties: { rounds: { type: "integer", minimum: 1, default: 3 } },
  required: ["rounds"],
  additionalProperties: false,
};

function lockWith(gameConfigSchema: unknown, gameConfig: unknown): RosterLockV1Config {
  const lock = makeValidLockConfig();
  if(gameConfigSchema !== undefined) lock.engine.gameConfigSchema = gameConfigSchema as never;
  if(gameConfig !== undefined) lock.gameConfig = gameConfig as never;
  return lock;
}

const INVALID_LOCKS: Array<[string, RosterLockV1Config]> = [
  ["a gameConfig without engine.gameConfigSchema", lockWith(undefined, { rounds: 1 })],
  ["engine.gameConfigSchema without a gameConfig", lockWith(SCHEMA, undefined)],
  ["a gameConfig that doesn't match engine.gameConfigSchema", lockWith(SCHEMA, { rounds: 0 })],
];

describe("POST /v1/game-launcher/:pluginName/validate-game-config - the lock's gameConfig", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setup(): Promise<TestServer> {
    const fixture = await createFixturePluginDir([PLUGIN_NAME]);
    cleanups.push(fixture.cleanup);
    const folder = await makeTempFolder();
    cleanups.push(() => cleanupFolder(folder));
    const server = await startTestServer(folder, undefined, fixture.pluginDir);
    cleanups.push(() => server.close());
    return server;
  }

  function post(server: TestServer, rosterConfig: RosterLockV1Config) {
    return fetch(`${server.httpUrl}/v1/game-launcher/${encodeURIComponent(PLUGIN_NAME)}/validate-game-config`, {
      method: "POST",
      headers: { Authorization: `Bearer ${server.authCode}`, "Content-Type": "application/json" },
      body: JSON.stringify({ gameConfig: {}, rosterConfig }),
    });
  }

  it("accepts a gameConfig matching engine.gameConfigSchema", async () => {
    const server = await setup();
    const res = await post(server, lockWith(SCHEMA, { rounds: 1 }));
    expect(res.status).toBe(200);
  });

  it.each(INVALID_LOCKS)("400s on %s", async (_label, lock) => {
    const server = await setup();
    const res = await post(server, lock);
    expect(res.status).toBe(400);
    expect((await errorBody(res)).error).toBe("Invalid lockConfig");
  });
});

describe("castRoomRequest - the lock's gameConfig", () => {
  function roomRequest(rosterConfig: RosterLockV1Config) {
    return {
      relay: { url: "http://relay.invalid", roomId: "room" },
      machine: { timestamp: 0, publicKey: "key", signature: "sig" },
      rosterConfig,
      playerSelections: { 0: {} },
    };
  }

  it("accepts a gameConfig matching engine.gameConfigSchema", () => {
    expect(() => castRoomRequest(roomRequest(lockWith(SCHEMA, { rounds: 1 })))).not.toThrow();
  });

  it.each(INVALID_LOCKS)("refuses %s before joining the room", (_label, lock) => {
    expect(() => castRoomRequest(roomRequest(lock))).toThrow();
  });
});
