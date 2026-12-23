import { describe, it, expect, afterEach } from "vitest";
import { writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { startTestServer } from "./helpers/server";
import { makeTempFolder, cleanupFolder } from "./helpers/piece";

describe("GET /util/file-system/roster-lock", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  it("summarises each top-level file in the roster-lock folder", async () => {
    const folder = await makeTempFolder();
    cleanups.push(() => cleanupFolder(folder));
    const server = await startTestServer(folder);
    cleanups.push(() => server.close());
    const root = server.rosterLockFolder;

    await mkdir(join(root, "sub-folder"), { recursive: true });
    await writeFile(join(root, "sub-folder", "nested.json"), "{}");
    await writeFile(join(root, ".hidden.json"), "{}");
    await writeFile(join(root, "a.roster-lock.json"), JSON.stringify({
      title: "A", engine: { name: "ikemen-go", version: "1.0" }, rosters: {},
    }));
    await writeFile(join(root, "b.json"), "{ not json");
    await writeFile(join(root, "c.json"), JSON.stringify({ hello: "world" }));
    await writeFile(join(root, "notes.txt"), "hello");

    const res = await fetch(`${server.httpUrl}/util/file-system/roster-lock`, {
      headers: { Authorization: `Bearer ${server.authCode}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.path).toBe(root);
    expect(body.files.map((f: { name: string, status: string }) => [f.name, f.status])).toEqual([
      ["a.roster-lock.json", "valid"],
      ["b.json", "invalid"],
      ["c.json", "invalid"],
      ["notes.txt", "other"],
    ]);
    expect(body.files[0]).toMatchObject({ title: "A", engine: { name: "ikemen-go", version: "1.0" } });
    expect(body.files[1].reason).toMatch(/not valid JSON/);
    expect(body.files[2].reason).toMatch(/missing engine\/rosters/);
  });
});
