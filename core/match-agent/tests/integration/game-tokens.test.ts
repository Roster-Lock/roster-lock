import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { request as httpRequest } from "node:http";
import { once } from "node:events";
import { WebSocket } from "ws";
import { CreateGameTokenResponse, GameTokenInfo, GameTokenSelf } from "@roster-lock/types";
import { startTestServer, TestServer, errorBody } from "./helpers/server";
import { makeTempFolder, cleanupFolder } from "./helpers/piece";
import { createRateLimiter } from "../../src/game-tokens/rate-limit";

const ENGINE = "test-engine";
const SITE = "https://game.example.com";

describe("game tokens", () => {
  let server: TestServer;
  let folder: string;

  async function start(options: Parameters<typeof startTestServer>[4] = {}) {
    folder = await makeTempFolder();
    server = await startTestServer(folder, undefined, undefined, undefined, options);
  }
  afterEach(async () => {
    await server.close();
    await cleanupFolder(folder);
  });

  function admin(extra: Record<string, string> = {}) {
    return { Authorization: `Bearer ${server.authCode}`, "Content-Type": "application/json", ...extra };
  }

  async function createToken(body: Record<string, unknown>): Promise<CreateGameTokenResponse> {
    const res = await fetch(`${server.httpUrl}/admin/game-tokens`, {
      method: "POST", headers: admin(), body: JSON.stringify(body),
    });
    expect(res.status).toBe(201);
    return res.json() as Promise<CreateGameTokenResponse>;
  }

  // A game route whose engine comes from the body - an empty logicIds list
  // answers [] without touching the DB, so a 200 means auth passed.
  function listDirect(token: string, engineName = ENGINE, headers: Record<string, string> = {}) {
    return fetch(`${server.httpUrl}/v1/piece/list-downloaded/direct`, {
      method: "QUERY",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ engineName, pieceType: "character", logicIds: [] }),
    });
  }

  describe("admin routes", () => {
    beforeEach(() => start());

    it("creates, lists and revokes a token", async () => {
      const { token, info } = await createToken({ name: "My Game", engine: ENGINE });
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      expect(info).toMatchObject({ name: "My Game", engine: ENGINE, origin: null, expiresAt: null, lastUsedAt: null });

      const listRes = await fetch(`${server.httpUrl}/admin/game-tokens`, { headers: admin() });
      const list = await listRes.json() as Array<GameTokenInfo>;
      expect(list.map(({ id }) => id)).toEqual([info.id]);
      // Only the hash is kept - the token itself never comes back.
      expect(JSON.stringify(list)).not.toContain(token);

      const delRes = await fetch(`${server.httpUrl}/admin/game-tokens/${info.id}`, { method: "DELETE", headers: admin() });
      expect(delRes.status).toBe(204);
      expect((await listDirect(token)).status).toBe(401);

      const again = await fetch(`${server.httpUrl}/admin/game-tokens/${info.id}`, { method: "DELETE", headers: admin() });
      expect(again.status).toBe(404);
    });

    it("rejects origins that aren't bare origins, and past expiries", async () => {
      for (const origin of ["https://game.example.com/", "https://game.example.com/play", "ftp://x.com", "nope"]) {
        const res = await fetch(`${server.httpUrl}/admin/game-tokens`, {
          method: "POST", headers: admin(), body: JSON.stringify({ name: "x", engine: ENGINE, origin }),
        });
        expect(res.status, origin).toBe(400);
      }
      const past = await fetch(`${server.httpUrl}/admin/game-tokens`, {
        method: "POST", headers: admin(), body: JSON.stringify({ name: "x", engine: ENGINE, expiresAt: Date.now() - 1000 }),
      });
      expect(past.status).toBe(400);
    });

    it("can't be used with a game token", async () => {
      const { token } = await createToken({ name: "g", engine: ENGINE });
      const res = await fetch(`${server.httpUrl}/admin/game-tokens`, { headers: { Authorization: `Bearer ${token}` } });
      expect(res.status).toBe(403);
    });
  });

  describe("game token scope", () => {
    beforeEach(() => start());

    it("reaches game routes for its own engine only", async () => {
      const { token } = await createToken({ name: "g", engine: ENGINE });
      const ok = await listDirect(token);
      expect(ok.status).toBe(200);
      await expect(ok.json()).resolves.toEqual([]);

      const other = await listDirect(token, "another-engine");
      expect(other.status).toBe(403);
    });

    it("the auth code still reaches game routes for any engine", async () => {
      expect((await listDirect(server.authCode, "any-engine")).status).toBe(200);
    });

    it("is refused by every admin-only route", async () => {
      const { token } = await createToken({ name: "g", engine: ENGINE });
      const headers = { Authorization: `Bearer ${token}` };
      for (const [method, path] of [
        ["GET", "/v1/input-bindings"],
        ["GET", "/v1/game-launcher/available"],
        ["POST", "/v1/plugins/sync-relay"],
        ["POST", "/v1/game-complete"],
        ["GET", "/util/file-system/roster-lock"],
        ["GET", "/editor/v1/plugins/download"],
      ]) {
        const res = await fetch(`${server.httpUrl}${path}`, { method, headers, body: method === "GET" ? undefined : "{}" });
        expect(res.status, `${method} ${path}`).toBe(403);
      }
    });

    it("is refused by admin-only WebSockets", async () => {
      const { token } = await createToken({ name: "g", engine: ENGINE });
      const ws = new WebSocket(`${server.wsUrl}/v1/game-launcher/processes?authorization=${token}`);
      const [code] = await once(ws, "close");
      expect(code).not.toBe(1000);
    });

    it("GET /v1/game-token/self describes the token and records last use", async () => {
      const { token, info } = await createToken({ name: "Self", engine: ENGINE, origin: SITE });
      const res = await fetch(`${server.httpUrl}/v1/game-token/self`, {
        headers: { Authorization: `Bearer ${token}`, Origin: SITE, "User-Agent": "TestBrowser/1.0" },
      });
      expect(res.status).toBe(200);
      await expect(res.json() as Promise<GameTokenSelf>).resolves.toEqual({
        name: "Self", engine: ENGINE, origin: SITE, expiresAt: null,
      });

      const [stored] = server.gameTokens.list().filter(({ id }) => id === info.id);
      expect(stored.lastUsedAt).toEqual(expect.any(Number));
      expect(stored.lastUserAgent).toBe("TestBrowser/1.0");
    });
  });

  describe("origin", () => {
    beforeEach(() => start());

    it("an origin-bound token needs exactly that Origin", async () => {
      const { token } = await createToken({ name: "web", engine: ENGINE, origin: SITE });
      expect((await listDirect(token, ENGINE, { Origin: SITE })).status).toBe(200);
      expect((await listDirect(token, ENGINE, { Origin: "https://evil.example.com" })).status).toBe(403);
      expect((await listDirect(token)).status).toBe(403);
    });

    it("a token without an origin is native-only", async () => {
      const { token } = await createToken({ name: "native", engine: ENGINE });
      expect((await listDirect(token)).status).toBe(200);
      const fromSite = await listDirect(token, ENGINE, { Origin: SITE });
      expect(fromSite.status).toBe(403);
      expect((await errorBody(fromSite)).error).toBe("This game token is for native games only");
    });
  });

  describe("expiry", () => {
    beforeEach(() => start());

    it("refuses an expired token", async () => {
      const { token } = server.gameTokens.create({ name: "trial", engine: ENGINE, expiresAt: Date.now() - 1 });
      const res = await listDirect(token);
      expect(res.status).toBe(401);
      expect((await errorBody(res)).error).toBe("Game token expired");
    });

    it("accepts a token before it expires", async () => {
      const { token } = await createToken({ name: "trial", engine: ENGINE, expiresAt: Date.now() + 60_000 });
      expect((await listDirect(token)).status).toBe(200);
    });
  });

  describe("rate limit", () => {
    beforeEach(() => start({ rateLimiter: createRateLimiter(2, 0) }));

    it("429s a game token over its burst, but never the auth code", async () => {
      const { token } = await createToken({ name: "g", engine: ENGINE });
      expect((await listDirect(token)).status).toBe(200);
      expect((await listDirect(token)).status).toBe(200);
      expect((await listDirect(token)).status).toBe(429);
      for (let i = 0; i < 3; i++) {
        expect((await listDirect(server.authCode)).status).toBe(200);
      }
    });
  });
});

describe("loopback guard", () => {
  let server: TestServer;
  let folder: string;
  beforeEach(async () => { folder = await makeTempFolder(); server = await startTestServer(folder); });
  afterEach(async () => { await server.close(); await cleanupFolder(folder); });

  function getWithHost(host: string): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port: server.port, path: "/", headers: { Host: host } }, (res) => {
        res.resume();
        resolve(res.statusCode!);
      });
      req.on("error", reject);
      req.end();
    });
  }

  it("accepts loopback Host headers", async () => {
    expect(await getWithHost(`localhost:${server.port}`)).toBe(200);
    expect(await getWithHost(`127.0.0.1:${server.port}`)).toBe(200);
    expect(await getWithHost(`[::1]:${server.port}`)).toBe(200);
  });

  it("refuses any other Host (DNS rebinding)", async () => {
    expect(await getWithHost(`evil.example.com:${server.port}`)).toBe(403);
  });
});
