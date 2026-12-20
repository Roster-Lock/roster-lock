import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { startServices, Services } from "../src/services.js";
import { EXAMPLE_DIR, GAME_DIR, REPO_DIR } from "../src/paths.js";

// Two copies of the Godot game play a whole match in --autoplay mode against
// the example's services: matchmaking, the Roster Lock room (selections,
// validation, merged stage, piece downloads), WebRTC through the game
// coordinator, the shared seed and every turn's commit/reveal. Both must
// report the same fight. Needs ./setup.sh to have run.

function findGodot(): string | undefined {
  for (const candidate of [process.env.GODOT, join(homedir(), ".local/bin/godot"), "godot"]) {
    if (!candidate) continue;
    try { execFileSync(candidate, ["--version", "--headless"], { stdio: "ignore" }); return candidate; }
    catch { /* next */ }
  }
}

const godot = findGodot();
const ready = godot
  && existsSync(join(GAME_DIR, "addons/webrtc_native"))
  && existsSync(join(REPO_DIR, "native/wrappers/godot/target/debug"));

type Result = {
  ok: boolean, error: string, winner: string, turns: number, hp: Record<string, number>,
  forfeit?: boolean, left?: boolean, reason?: string,
  characters: Array<string>, stage: string, history: Array<Array<string>>, origins: Record<string, string>,
};

type PlayOptions = {
  args?: Array<string>,
  // Kills the process (no goodbye - like a crash) once its output contains this.
  killWhen?: string,
};

// Resolves with the game's RESULT, or null if it was killed.
function play(
  name: string, piecesFolder: string, picks: { character: string, stage: string }, options: PlayOptions = {},
): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(godot!, [
      "--headless", "--path", GAME_DIR, "--",
      "--autoplay", `--name=${name}`, `--pieces=${piecesFolder}`,
      `--character=${picks.character}`, `--stage=${picks.stage}`,
      ...(options.args ?? []),
    ], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let killed = false;
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (options.killWhen && !killed && output.includes(options.killWhen)) {
        killed = true;
        child.kill("SIGKILL");
      }
    });
    child.stderr.on("data", (chunk) => { output += chunk; });
    const timer = setTimeout(() => child.kill(), 110_000);
    child.on("exit", () => {
      clearTimeout(timer);
      const line = output.split("\n").find((l) => l.startsWith("RESULT "));
      if (killed) resolve(null as unknown as Result);
      else if (line) resolve(JSON.parse(line.slice("RESULT ".length)));
      else reject(new Error(`${name} printed no result:\n${output}`));
    });
  });
}

describe.skipIf(!ready)("the Godot example: two players, one match", () => {
  let services: Services;
  let scratch: string;

  beforeAll(async () => {
    // The project's first headless import can crash on exit (Godot 4.8 +
    // gdext); make sure it has happened before the players start.
    try { execFileSync(godot!, ["--headless", "--path", GAME_DIR, "--import"], { stdio: "ignore" }); } catch { /* see above */ }
    scratch = mkdtempSync(join(tmpdir(), "roster-lock-godot-match-"));
    services = await startServices();
  }, 120_000);

  afterAll(async () => {
    await services?.stop();
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  });

  async function match(picks: [{ character: string, stage: string }, { character: string, stage: string }]) {
    const [a, b] = await Promise.all([
      play("A", join(scratch, "a"), picks[0]),
      play("B", join(scratch, "b"), picks[1]),
    ]);
    expect(a, JSON.stringify(a)).toMatchObject({ ok: true });
    expect(b, JSON.stringify(b)).toMatchObject({ ok: true });
    // The same fight on both machines.
    const { origins: _a, ...fightA } = a;
    const { origins: _b, ...fightB } = b;
    expect(fightA).toEqual(fightB);
    return [a, b];
  }

  it("plays a whole match and both machines agree on it, then plays again from what's downloaded", async () => {
    const picks = [{ character: "red", stage: "forest" }, { character: "metal", stage: "city-street" }] as const;
    const [a, b] = await match([...picks] as any);
    expect([...a.characters].sort()).toEqual(["metal", "red"]);
    expect(["forest", "city-street"]).toContain(a.stage);
    expect(Object.values(a.hp).some((hp) => hp === 0)).toBe(true);
    expect(a.history.length).toBe(a.turns);
    for (const result of [a, b]) {
      expect(Object.values(result.origins).every((origin) => origin === "downloaded")).toBe(true);
    }

    // Same players' folders, same picks: the characters are already there.
    const [c, d] = await match([...picks] as any);
    for (const result of [c, d]) {
      expect(result.origins["character/red"]).toBe("indexed");
      expect(result.origins["character/metal"]).toBe("indexed");
    }
  }, 240_000);

  it("a pick downloaded from the select page is already there when the match starts", async () => {
    const picks = [{ character: "black", stage: "training" }, { character: "white", stage: "training" }];
    const [a, b] = await Promise.all([
      play("A", join(scratch, "pre-a"), picks[0], { args: ["--download-picks"] }),
      play("B", join(scratch, "pre-b"), picks[1]),
    ]);
    expect(a, JSON.stringify(a)).toMatchObject({ ok: true });
    expect(b, JSON.stringify(b)).toMatchObject({ ok: true });
    expect(a.origins["character/black"]).toBe("indexed");
    expect(a.origins["stage/training"]).toBe("indexed");
    expect(a.origins["character/white"]).toBe("downloaded");
    expect(b.origins["character/white"]).toBe("downloaded");
  }, 120_000);

  it("a player who leaves mid-fight hands the other a forfeit win", async () => {
    const picks = { character: "blue", stage: "training" };
    const [stayed, left] = await Promise.all([
      play("A", join(scratch, "a"), picks),
      play("B", join(scratch, "b"), picks, { args: ["--leave-at-turn=2"] }),
    ]);
    expect(left, JSON.stringify(left)).toMatchObject({ ok: true, left: true });
    expect(stayed, JSON.stringify(stayed)).toMatchObject({ ok: true, forfeit: true, reason: "the opponent left the match" });
    expect(left.winner).toBe(stayed.winner);
  }, 120_000);

  it("a player whose game dies mid-fight is noticed within seconds", async () => {
    const picks = { character: "yellow", stage: "forest" };
    let killedAt = 0;
    const stayedPromise = play("A", join(scratch, "a"), picks);
    const crashed = await play("B", join(scratch, "b"), picks, { killWhen: "[B] turn 2" });
    killedAt = Date.now();
    expect(crashed).toBeNull();
    const stayed = await stayedPromise;
    expect(stayed, JSON.stringify(stayed)).toMatchObject({ ok: true, forfeit: true, reason: "the opponent stopped responding" });
    // GONE_AFTER is 5s of silence (scripts/net/peer_link.gd).
    expect(Date.now() - killedAt).toBeLessThan(12_000);
  }, 120_000);
});

void EXAMPLE_DIR;
