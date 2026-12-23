import { describe, it, expect, afterEach } from "vitest";
import { writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { startTestServer, TestServer } from "./helpers/server";
import { makeTempFolder, cleanupFolder, makeEngine } from "./helpers/piece";

describe("GET /util/file-system/roster-lock/:path", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setup(): Promise<{ server: TestServer, rosterLockFolder: string }> {
    const folder = await makeTempFolder();
    cleanups.push(() => cleanupFolder(folder));
    const server = await startTestServer(folder);
    cleanups.push(() => server.close());
    return { server, rosterLockFolder: server.rosterLockFolder };
  }

  function auth(server: TestServer): HeadersInit {
    return { Authorization: `Bearer ${server.authCode}` };
  }

  function url(server: TestServer, name: string): string {
    return `${server.httpUrl}/util/file-system/roster-lock/${encodeURIComponent(name)}`;
  }

  // The actual fix for this feature's exposure - only bare file names
  // directly inside the roster-lock folder are accepted.
  it.each([
    ["an absolute path", "/etc/passwd"],
    ["a .. climb", "../secret.json"],
    ["a subfolder path", "sub/nested.roster-lock.json"],
    ["a backslash path", "sub\\nested.roster-lock.json"],
    ["a dotfile", ".hidden.json"],
  ])("400s for %s", async (_label, name) => {
    const { server } = await setup();
    const res = await fetch(url(server, name), { headers: auth(server) });
    expect(res.status).toBe(400);
  });

  it("404s for a file that doesn't exist in the folder", async () => {
    const { server } = await setup();
    const res = await fetch(url(server, "nope.roster-lock.json"), { headers: auth(server) });
    expect(res.status).toBe(404);
  });

  it("400s when the file isn't valid JSON", async () => {
    const { server, rosterLockFolder } = await setup();
    await writeFile(join(rosterLockFolder, "garbage.roster-lock.json"), "not json");
    const res = await fetch(url(server, "garbage.roster-lock.json"), { headers: auth(server) });
    expect(res.status).toBe(400);
  });

  it("400s when the JSON doesn't look like a roster-lock config", async () => {
    const { server, rosterLockFolder } = await setup();
    await writeFile(join(rosterLockFolder, "unrelated.json"), JSON.stringify({ hello: "world" }));
    const res = await fetch(url(server, "unrelated.json"), { headers: auth(server) });
    expect(res.status).toBe(400);
  });

  it("reads and returns a valid roster-lock config", async () => {
    const { server, rosterLockFolder } = await setup();
    const config = { version: 1, engine: makeEngine(), rosters: { character: [] } };
    await writeFile(join(rosterLockFolder, "fixture.roster-lock.json"), JSON.stringify(config));

    const res = await fetch(url(server, "fixture.roster-lock.json"), { headers: auth(server) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(config);
  });

  it("400s when the name is a directory", async () => {
    const { server, rosterLockFolder } = await setup();
    await mkdir(join(rosterLockFolder, "a-directory"));
    const res = await fetch(url(server, "a-directory"), { headers: auth(server) });
    expect(res.status).toBe(400);
  });
});
