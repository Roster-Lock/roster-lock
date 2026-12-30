import { describe, it, expect } from "vitest";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { RosterLockV1Config } from "@roster-lock/types";
import { IKEMEN_ENGINE_CONFIG } from "@roster-lock/game-launcher-ikemen-go/engine-config";
import {
  assertGameLauncherAllowed, assertGameConfigValid, gameCoordinatorFor, relayCoordinatorFor, IKEMEN_PLUGIN_NAME,
} from "../src/game-launchers";
import { SIGNATURE } from "@roster-lock/utils";
import { ROOM_WEBHOOK_KEY } from "@roster-lock/room-utils";

const API_KEY = SIGNATURE.SYMMETRIC.generateKey();
import { Env } from "../src/types";

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    ROOM_SESSION: {} as any,
    DB: {} as any,
    ...overrides,
  };
}

describe("assertGameLauncherAllowed", () => {
  it("rejects a plugin name other than ikemen-go", async () => {
    await expect(
      assertGameLauncherAllowed("some-other-plugin", { engine: IKEMEN_ENGINE_CONFIG })
    ).rejects.toThrow(/not allowed/);
  });

  it("rejects when pieceDefinitions doesn't match ikemen-go's", async () => {
    const wrongPieceDefinitions = { character: { selectionStrategy: "personal", requires: [], pathVariables: [], assets: [] } };
    await expect(
      assertGameLauncherAllowed(IKEMEN_PLUGIN_NAME, { engine: { ...IKEMEN_ENGINE_CONFIG, pieceDefinitions: wrongPieceDefinitions } })
    ).rejects.toThrow(/engine config/);
  });

  // The hash covers the whole engine section, not just pieceDefinitions.
  it.each([
    ["name", { name: "ikemen-go-fork" }],
    ["version", { version: "9.9.9" }],
    ["gameConfigSchema", { gameConfigSchema: { type: "object" } }],
    ["suggestedSelections", { suggestedSelections: {} }],
  ])("rejects a changed %s", async (_field, change) => {
    await expect(
      assertGameLauncherAllowed(IKEMEN_PLUGIN_NAME, { engine: { ...IKEMEN_ENGINE_CONFIG, ...change } })
    ).rejects.toThrow(/engine config/);
  });

  it("accepts ikemen-go's own engine config", async () => {
    await expect(
      assertGameLauncherAllowed(IKEMEN_PLUGIN_NAME, { engine: IKEMEN_ENGINE_CONFIG })
    ).resolves.toBeUndefined();
  });

  it("accepts the published example locks", async () => {
    for(const mode of ["single", "tag", "turns"]){
      const lock = JSON.parse(readFileSync(
        join(__dirname, `../../../roster-locks/mugen-${mode}.roster-lock.json`), "utf-8"
      ));
      await expect(assertGameLauncherAllowed(IKEMEN_PLUGIN_NAME, lock), mode).resolves.toBeUndefined();
    }
  });

  it("rejects a rosterConfig missing engine", async () => {
    await expect(assertGameLauncherAllowed(IKEMEN_PLUGIN_NAME, {})).rejects.toThrow(/engine is required/);
  });
});

// Real fixtures, same ones plugins/game-launcher/ikemen-go's own tests use - proves this
// deep-imports the plugin's real validateGameConfig (not a re-implemented copy of its rules),
// the same function titled-room/client's Create.tsx calls locally via the bridge before submitting.
const MUGEN_ROSTER_LOCKS = join(__dirname, "../../../../mugen/roster-locks");
function loadLock(mode: string): RosterLockV1Config {
  return JSON.parse(readFileSync(join(MUGEN_ROSTER_LOCKS, `mugen-${mode}.roster-lock.json`), "utf-8"));
}

describe("assertGameConfigValid", () => {
  // ikemen-go takes every match setting from the lock's gameConfig, so a room's own
  // gameConfig is always empty.
  function withLockGameConfig(lock: RosterLockV1Config, settings: Record<string, unknown>){
    lock.gameConfig = { ...lock.gameConfig, ...settings } as never;
    return lock;
  }

  it("rejects a teamMode/selection-config mismatch via the plugin's real validator", async () => {
    await expect(
      assertGameConfigValid(IKEMEN_PLUGIN_NAME, {}, withLockGameConfig(loadLock("tag"), { teamMode: "single" }))
    ).rejects.toThrow(/"single" team mode expects exactly 1 character/);
  });

  it("accepts the published locks with an empty room gameConfig", async () => {
    await expect(assertGameConfigValid(IKEMEN_PLUGIN_NAME, {}, loadLock("single"))).resolves.toBeUndefined();
  });

  it("rejects a room trying to set match settings - the lock decides", async () => {
    await expect(
      assertGameConfigValid(IKEMEN_PLUGIN_NAME, { rounds: 1 }, loadLock("single"))
    ).rejects.toThrow(/a room can't set them/);
  });

  it("rejects \"simul\" pinned in the lock the same way the client-side check would", async () => {
    await expect(
      assertGameConfigValid(IKEMEN_PLUGIN_NAME, {}, withLockGameConfig(loadLock("tag"), { teamMode: "simul" }))
    ).rejects.toThrow(/doesn't support "simul" team mode yet/);
  });

  it("passes through unchecked for a plugin name other than ikemen-go", async () => {
    await expect(
      assertGameConfigValid("some-other-plugin", { anything: "goes" }, loadLock("tag"))
    ).resolves.toBeUndefined();
  });
});

describe("gameCoordinatorFor", () => {
  it("throws when no coordinator is configured", async () => {
    await expect(gameCoordinatorFor(makeEnv(), IKEMEN_PLUGIN_NAME)).rejects.toThrow(/no game coordinator/);
  });

  it("returns the configured coordinator when env vars are set", async () => {
    const env = makeEnv({
      IKEMEN_COORDINATOR_TYPE: "direct-ip", IKEMEN_COORDINATOR_URL: "http://localhost:7446",
      IKEMEN_COORDINATOR_WEBHOOK_URL: "http://direct-ip-coordinator:80",
      IKEMEN_COORDINATOR_API_KEY: API_KEY,
    });
    await expect(gameCoordinatorFor(env, IKEMEN_PLUGIN_NAME)).resolves.toEqual({
      type: "direct-ip", url: "http://localhost:7446",
      webhookUrl: "http://direct-ip-coordinator:80", apiKey: API_KEY,
    });
  });

  it("throws when the public URL is set but the api key is missing", async () => {
    const env = makeEnv({
      IKEMEN_COORDINATOR_TYPE: "direct-ip", IKEMEN_COORDINATOR_URL: "http://localhost:7446",
      IKEMEN_COORDINATOR_WEBHOOK_URL: "http://direct-ip-coordinator:80",
    });
    await expect(gameCoordinatorFor(env, IKEMEN_PLUGIN_NAME)).rejects.toThrow(/IKEMEN_COORDINATOR_API_KEY/);
  });

  it("throws for a plugin name other than ikemen-go", async () => {
    await expect(gameCoordinatorFor(makeEnv(), "some-other-plugin")).rejects.toThrow(/No game-launcher config/);
  });
});

describe("relayCoordinatorFor", () => {
  const coordinator = { type: "direct-ip", url: "http://localhost:7446", webhookUrl: "http://direct-ip-coordinator:80", apiKey: API_KEY };
  const room = {
    rosterConfigHash: "roster-hash",
    machines: [{ machineId: "m1", publicKey: "pk1", displayName: "P1", playerCount: 1 }],
  };

  it("hands the relay a key derived for this room, never the api key", async () => {
    const relay = await relayCoordinatorFor(coordinator, room);
    expect(relay.successWebhookUrl).toBe("http://direct-ip-coordinator:80/webhook/room-complete");
    expect(relay.failureWebhookUrl).toBe("http://direct-ip-coordinator:80/webhook/room-failure");
    expect(relay.webhookKey).not.toBe(API_KEY);
    expect(JSON.stringify(relay)).not.toContain(API_KEY);
    expect(relay.webhookKey).toBe(await ROOM_WEBHOOK_KEY.derive(API_KEY, {
      nonce: relay.webhookKeyNonce, rosterConfigHash: room.rosterConfigHash, machines: room.machines,
    }));
  });

  it("uses a fresh nonce (and so a fresh key) per room", async () => {
    const [a, b] = await Promise.all([relayCoordinatorFor(coordinator, room), relayCoordinatorFor(coordinator, room)]);
    expect(a.webhookKeyNonce).not.toBe(b.webhookKeyNonce);
    expect(a.webhookKey).not.toBe(b.webhookKey);
  });
});
