import type { describe, it, expect, beforeAll, afterAll } from "vitest";
import { SIGNATURE_SYMMETRIC } from "@roster-lock/utils";
import { RelayHarness, LocalAuthHarnessConfig } from "./harness.js";
import { startFakeGitRepo } from "./fake-git-repo.js";
import {
  generateMachineDef, registerMatchmaker, createRoom, connectMachineSocket, machineAuthParams,
  waitForBridgeEvent, waitForSocketClose, startFakeCoordinator,
} from "./full-protocol-client.js";

// Injected rather than imported directly: every caller already has its own
// vitest devDependency running the show, and taking these as params (typed
// only, at zero runtime cost) means this package never needs vitest as a
// real dependency or risks resolving a second, disconnected instance of it.
export type ConformanceTestApi = {
  describe: typeof describe;
  it: typeof it;
  expect: typeof expect;
  beforeAll: typeof beforeAll;
  afterAll: typeof afterAll;
};

export const CONFORMANCE_CONFIG: LocalAuthHarnessConfig = {
  auth: "local",
  // A production-format SymmetricSignatureKey (64 hex chars), so the suite
  // runs without the non-production key warning. Test-only, not a real secret.
  jwtSecret: "c0f0e7a1c0f0e7a1c0f0e7a1c0f0e7a1c0f0e7a1c0f0e7a1c0f0e7a1c0f0e7a1",
  initialAdmin: { username: "conformance-admin", password: "conformance-password" },
  adminApiKey: "a91e5c0da91e5c0da91e5c0da91e5c0da91e5c0da91e5c0da91e5c0da91e5c0d",
};

// What the suite's fake repo says main points at. The relay follows main
// (PLUGIN_MANIFEST_COMMIT=main), so this is the pin it should hand out.
const FAKE_MAIN_COMMIT = "0123456789abcdef0123456789abcdef01234567";

// Black-box checks that only assume "this thing answers the relay HTTP
// protocol on a port" - run identically against cloudflare, single-host, or
// any future implementation via a RelayHarness adapter. Complements each
// implementation's own white-box tests (which drive internals directly);
// this is what proves they actually agree with each other.
export function runRelayConformanceSuite(harness: RelayHarness, api: ConformanceTestApi) {
  const { describe, it, expect, beforeAll, afterAll } = api;

  describe("relay protocol conformance", () => {
    let baseUrl: string;
    let fakeGitRepo: Awaited<ReturnType<typeof startFakeGitRepo>> | undefined;

    beforeAll(async () => {
      fakeGitRepo = await startFakeGitRepo(FAKE_MAIN_COMMIT);
      ({ baseUrl } = await harness.start({
        ...CONFORMANCE_CONFIG,
        pluginManifestCommit: "main",
        pluginManifestRepo: fakeGitRepo.repoUrl,
      }));
    }, 60_000);

    afterAll(async () => {
      await harness.stop();
      await fakeGitRepo?.close();
    });

    it("bootstraps the initial admin on first login and returns a JWT", async () => {
      const res = await fetch(`${baseUrl}/api/v1/admin/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(CONFORMANCE_CONFIG.initialAdmin),
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { token?: unknown; passwordExpired?: unknown };
      expect(typeof body.token).toBe("string");
      expect(body.passwordExpired).toBe(true);
    });

    it("rejects a login with the wrong password", async () => {
      const res = await fetch(`${baseUrl}/api/v1/admin/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: CONFORMANCE_CONFIG.initialAdmin.username, password: "not-it" }),
      });
      expect(res.status).toBe(401);
      expect((await res.json() as { error?: unknown }).error).toBe("Invalid credentials");
    });

    it("accepts the admin API key on the matchmaker routes, not on /admin", async () => {
      const withKey = (path: string, key = CONFORMANCE_CONFIG.adminApiKey) =>
        fetch(`${baseUrl}/api/v1${path}`, { headers: { Authorization: `Bearer ${key}` } });
      expect((await withKey("/matchmaker")).status).toBe(200);
      expect((await withKey("/matchmaker", "0".repeat(64))).status).toBe(401);
      expect((await withKey("/admin/me")).status).toBe(401);
    });

    it("rejects room creation with a malformed body", async () => {
      const res = await fetch(`${baseUrl}/api/v1/room`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ nonsense: true }),
      });
      expect(res.status).toBe(400);
      expect((await res.json() as { error?: unknown }).error).toBe("Invalid body");
    });

    it("rejects room creation against an unregistered matchmaker", async () => {
      const res = await fetch(`${baseUrl}/api/v1/room`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rosterConfig: {},
          rosterConfigHash: "deadbeef",
          machines: [],
          coordinator: false,
          publicKey: "not-a-registered-key",
          signature: "not-a-real-signature",
        }),
      });
      expect(res.status).toBe(401);
      expect((await res.json() as { error?: unknown }).error).toBe("Invalid matchmaker");
    });

    it("runs the full room protocol: two machines converge on all-download", async () => {
      const loginRes = await fetch(`${baseUrl}/api/v1/admin/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(CONFORMANCE_CONFIG.initialAdmin),
      });
      const { token: adminToken } = await loginRes.json() as { token: string };

      const matchmakerKeys = await registerMatchmaker(baseUrl, adminToken, "conformance-matchmaker");
      const machines = [
        await generateMachineDef("machine-a", "Machine A"),
        await generateMachineDef("machine-b", "Machine B"),
      ];

      const roomId = await createRoom(baseUrl, matchmakerKeys, machines);

      // Each connection wires its own honest-machine handlers before its
      // socket even opens (see connectMachineSocket) - no separate wiring
      // step here, since waiting on all of them first would race the relay,
      // which can start messaging a machine the instant *its* socket is
      // open, without waiting for our client-side Promise.all too.
      const pluginChecks: Array<unknown> = [];
      const connections = await Promise.all(
        machines.map((machine) => connectMachineSocket(baseUrl, roomId, machine, (value) => pluginChecks.push(value))),
      );

      const allDownloads = connections.map(({ bridge }) => waitForBridgeEvent(bridge, "all-download"));
      const errors = connections.map(({ bridge }) => waitForBridgeEvent<string>(bridge, "error"));
      const closes = connections.map(({ ws }) => waitForSocketClose(ws));

      await Promise.race([
        Promise.all(allDownloads),
        Promise.race(errors).then((reason) => { throw new Error(`Room reported an error: ${reason}`); }),
      ]);

      for (const { code, reason } of await Promise.all(closes)) {
        expect(code).toBe(1000);
        expect(reason).toBe("completed");
      }
      // The first step hands every machine the room's pinned commit.
      expect(pluginChecks).toEqual([
        { pluginManifestCommit: FAKE_MAIN_COMMIT }, { pluginManifestCommit: FAKE_MAIN_COMMIT },
      ]);
    }, 20_000);

    it("hands out the commit main points at, and pins it in each room for that room's machines only", async () => {
      const relayRes = await fetch(`${baseUrl}/api/v1/plugin-manifest`);
      expect(relayRes.status).toBe(200);
      expect(await relayRes.json()).toEqual({ commit: FAKE_MAIN_COMMIT });

      const loginRes = await fetch(`${baseUrl}/api/v1/admin/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(CONFORMANCE_CONFIG.initialAdmin),
      });
      const { token: adminToken } = await loginRes.json() as { token: string };
      const matchmakerKeys = await registerMatchmaker(baseUrl, adminToken, "conformance-plugin-pin");
      const machine = await generateMachineDef("machine-pin", "Machine Pin");
      const outsider = await generateMachineDef("machine-outsider", "Outsider");
      const roomId = await createRoom(baseUrl, matchmakerKeys, [machine]);

      const roomUrl = `${baseUrl}/api/v1/room/${roomId}/plugin-manifest`;
      const roomRes = await fetch(`${roomUrl}?${await machineAuthParams(roomId, machine)}`);
      expect(roomRes.status).toBe(200);
      expect(await roomRes.json()).toEqual({ commit: FAKE_MAIN_COMMIT });

      const outsiderRes = await fetch(`${roomUrl}?${await machineAuthParams(roomId, outsider)}`);
      expect(outsiderRes.status).toBe(403);
      expect((await fetch(roomUrl)).status).toBe(403);
    });

    it("rejects a coordinator whose webhook key isn't a derived HMAC key", async () => {
      const res = await fetch(`${baseUrl}/api/v1/room`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rosterConfig: {},
          rosterConfigHash: "deadbeef",
          machines: [],
          coordinator: {
            successWebhookUrl: "http://127.0.0.1:1/success",
            webhookKey: "not-a-hex-hmac-key",
            webhookKeyNonce: "0123456789abcdef",
          },
          publicKey: "not-a-registered-key",
          signature: "not-a-real-signature",
        }),
      });
      expect(res.status).toBe(400);
    });

    it("delivers a signed success webhook to the coordinator the matchmaker delegated to", async () => {
      const loginRes = await fetch(`${baseUrl}/api/v1/admin/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(CONFORMANCE_CONFIG.initialAdmin),
      });
      const { token: adminToken } = await loginRes.json() as { token: string };

      // Only the matchmaker is registered - the coordinator is just named in
      // its signed create-room request.
      const matchmakerKeys = await registerMatchmaker(baseUrl, adminToken, "conformance-delegating-matchmaker");
      const apiKey = SIGNATURE_SYMMETRIC.generateKey();
      const fakeCoordinator = await startFakeCoordinator(apiKey);
      try {
        const machines = [
          await generateMachineDef("machine-c", "Machine C"),
          await generateMachineDef("machine-d", "Machine D"),
        ];
        const roomId = await createRoom(baseUrl, matchmakerKeys, machines, fakeCoordinator.coordinator);

        const connections = await Promise.all(
          machines.map((machine) => connectMachineSocket(baseUrl, roomId, machine)),
        );
        const closes = connections.map(({ ws }) => waitForSocketClose(ws));

        const webhook = await fakeCoordinator.nextWebhook();
        expect(webhook.path).toBe("/success");
        expect(webhook.signatureValid).toBe(true);
        expect(webhook.rawBody).not.toContain(apiKey);
        const body = JSON.parse(webhook.rawBody);
        expect(body.roomId).toBe(roomId);
        // Only the nonce comes back - never the room's webhook key.
        expect(body.coordinator).toBeUndefined();
        expect(typeof body.webhookKeyNonce).toBe("string");
        expect(body.machines.map((m: { machineId: string }) => m.machineId).sort()).toEqual(["machine-c", "machine-d"]);

        for (const { reason } of await Promise.all(closes)) expect(reason).toBe("completed");
      } finally {
        await fakeCoordinator.close();
      }
    }, 20_000);
  });
}
