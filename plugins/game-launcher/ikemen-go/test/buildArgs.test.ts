import { describe, it, expect } from "vitest";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { StartGameArgs, RosterLockV1Config } from "@roster-lock/types";
import { buildIkemenArgs, IkemenRoomConfig, IkemenNetplay } from "../src/startGame/buildArgs";
import { resolveOfficialTeamMode } from "../src/selectionValidation";

// The real MUGEN example config, not a hand-written stub - it's what proves the
// defName convention survives a config the editor actually produced. Rebuild it
// with examples/mugen/build-draft.sh.
const EXAMPLE_DIR = join(__dirname, "../../../../examples/mugen/roster-locks");
const DRAFT_PATH = join(EXAMPLE_DIR, "mugen.rosterlock.draft.json");
const rosterConfig: RosterLockV1Config = JSON.parse(readFileSync(DRAFT_PATH, "utf-8")).stagedLock;

// One published lock per team mode - same engine and rosters, different
// selection config.
function loadLock(mode: string): RosterLockV1Config {
  return JSON.parse(readFileSync(join(EXAMPLE_DIR, `mugen-${mode}.roster-lock.json`), "utf-8"));
}

const KFM = "@elecbyte/kung-fu-man";
// Deliberately used throughout: its def is kfm_zss.def while every asset that
// def references is kfm.* - so anything inferring the def name from the folder
// or from a sibling asset gets this one wrong.
const KFM_ZSS = "@elecbyte/kung-fu-man-zss";
// Baiken/Kyo were dropped from the mugen example fixtures in favor of
// content built entirely from Elecbyte's own Kung Fu Man - reuse two of
// those variants here instead, keeping the "same defName convention as
// something the config-editor actually produced" spirit of this file.
const BAIKEN = "@elecbyte/kung-fu-man-thunder";
const KYO = "@elecbyte/kung-fu-man-shadow";
const TRAINING_ROOM = "@elecbyte/training-room";

const HOST: IkemenNetplay = { party: "host", port: 7500 };
const LOG_PATH = "/tmp/roster-lock-ikemen-log.txt";

// match-agent names piece folders with a ULID, never with the piece's own name.
function folderFor(pieceId: string){
  return `/var/roster-lock/pieces/ikemen-go/${pieceId.replace(/[^a-z0-9]/gi, "")}-01j9k2xq7f8m3v0anb5cywd6re`;
}

function downloadFor(pieceType: string, pieceId: string){
  return {
    pieceType, pieceId,
    pieceVersions: { logic: "logic-hash", media: "media-hash" },
    folder: folderFor(pieceId),
  };
}

async function buildArgs(
  sides: Record<string, Array<string>>,
  options: {
    stage?: string,
    // The room's gameConfig - ikemen-go never reads it.
    gameConfig?: unknown,
    // Merged into the lock's gameConfig, which is what actually decides.
    lockGameConfig?: Record<string, unknown>,
    // Motif pieces to put on the roster in place of the lock's own (and in the final
    // selection/downloads, the way a "mandatory" piece type ends up there). Left out,
    // the lock's own motifs are selected and downloaded.
    motifs?: Array<string>,
    connection?: IkemenNetplay,
    config?: RosterLockV1Config,
  } = {},
){
  const characterIds = Object.values(sides).flat();
  const config = JSON.parse(JSON.stringify(options.config ?? rosterConfig)) as RosterLockV1Config;
  if(options.lockGameConfig){
    config.gameConfig = { ...config.gameConfig, ...options.lockGameConfig } as never;
  }
  const motifs = options.motifs ?? (config.rosters.motif ?? []).map((piece) => piece.id);
  if(options.motifs){
    config.rosters.motif = motifs.map((id) => ({
      ...config.rosters.stage[0], id, pathVariables: {},
    }));
  }
  const args = {
    relayRoomId: "room-1",
    currentMachine: { machineId: "m1", publicKey: "pk", privateKeyFile: "/tmp/key" },
    allMachines: [],
    rosterConfig: config,
    gameConfig: options.gameConfig,
    selectionResult: {
      finalSelection: {
        character: {
          type: "personal",
          value: Object.fromEntries(
            Object.entries(sides).map(([playerId, ids]) => [playerId, ids.map((id) => ({ id, required: {} }))])
          ),
        },
        ...(options.stage ? { stage: { type: "shared", value: [{ id: options.stage, required: {} }] } } : {}),
        motif: { type: "shared", value: motifs.map((id) => ({ id, required: {} })) },
      },
      downloadResults: {
        character: Object.fromEntries(characterIds.map((id) => [id, downloadFor("character", id)])),
        stage: options.stage ? { [options.stage]: downloadFor("stage", options.stage) } : {},
        motif: Object.fromEntries(motifs.map((id) => [id, downloadFor("motif", id)])),
      },
    },
  } as unknown as StartGameArgs<IkemenRoomConfig>;
  const officialTeamMode = await resolveOfficialTeamMode(config);
  return buildIkemenArgs(options.connection ?? HOST, args, officialTeamMode, LOG_PATH);
}

// Reads the value Ikemen would see for a flag, e.g. valueOf(args, "-p1").
function valueOf(args: Array<string>, flag: string){
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

describe("buildIkemenArgs - character def paths", () => {
  it("points -p<n> at the .def file inside the piece folder, not the folder", async () => {
    const args = await buildArgs({ alice: [KFM], bob: [BAIKEN] });
    expect(valueOf(args, "-p1")).toBe(join(folderFor(KFM), "kfm.def"));
    expect(valueOf(args, "-p2")).toBe(join(folderFor(BAIKEN), "kfm_thunder.def"));
  });

  it("uses the defName path variable rather than anything derivable from the folder", async () => {
    const args = await buildArgs({ alice: [KFM_ZSS], bob: [KYO] });
    // The folder is a ULID and the piece's other assets are all kfm.* - only
    // pathVariables.defName knows this file is kfm_zss.def.
    expect(valueOf(args, "-p1")).toBe(join(folderFor(KFM_ZSS), "kfm_zss.def"));
    expect(valueOf(args, "-p1")).not.toContain("kfm.def");
    expect(valueOf(args, "-p2")).toBe(join(folderFor(KYO), "kfm_shadow.def"));
  });

  it("never passes a bare folder to Ikemen", async () => {
    const args = await buildArgs({ alice: [KFM], bob: [KYO] }, { stage: TRAINING_ROOM });
    for(const flag of ["-p1", "-p2", "-s"]){
      expect(valueOf(args, flag)).toMatch(/\.def$/);
    }
  });

  it("resolves the stage's def the same way", async () => {
    const args = await buildArgs({ alice: [KFM], bob: [KYO] }, { stage: TRAINING_ROOM });
    expect(valueOf(args, "-s")).toBe(join(folderFor(TRAINING_ROOM), "stage0.def"));
  });

  it("omits -s entirely when nothing picked a stage", async () => {
    expect(await buildArgs({ alice: [KFM], bob: [KYO] })).not.toContain("-s");
  });
});

describe("buildIkemenArgs - team modes", () => {
  it("emits the numeric TeamMode, since Ikemen reads -tmode with tonumber()", async () => {
    const cases = { single: "0", turns: "2", tag: "3" } as const;
    for(const [name, expected] of Object.entries(cases)){
      const args = await buildArgs({ alice: [KFM], bob: [KYO] }, { config: loadLock(name) });
      expect(valueOf(args, "-tmode1")).toBe(expected);
      expect(valueOf(args, "-tmode2")).toBe(expected);
    }
  });

  // Each published lock carries one of the four selection configs, all four of
  // which are registered in engine.officialSelections. The mode follows from
  // whichever one the room agreed on.
  it.each([
    ["single", "0", 1],
    ["tag", "3", 3],
    ["turns", "2", 4],
  ])("runs the %s lock in its own mode", async (mode, expected, count) => {
    const lock = loadLock(mode);
    const picks = [KFM, BAIKEN, KYO, KFM_ZSS].slice(0, count);
    const args = await buildArgs({ alice: picks, bob: picks }, { config: lock });
    expect(valueOf(args, "-tmode1")).toBe(expected);
    expect(valueOf(args, "-tmode2")).toBe(expected);
    // ...and that config really does ask for this many characters.
    expect(lock.selection.piece.character.validation.count).toBe(count);
  });

  it("refuses a lock whose teamMode disagrees with the selection config's official tag", async () => {
    await expect(buildArgs({ alice: [KFM, BAIKEN, KYO], bob: [KFM, BAIKEN, KYO] }, {
      config: loadLock("tag"),
      lockGameConfig: { teamMode: "turns" },
    })).rejects.toThrow(/gameConfig\.teamMode is "turns".*as "tag"/);
  });

  it("never reads the room's gameConfig", async () => {
    const args = await buildArgs({ alice: [KFM, BAIKEN, KYO], bob: [KFM, BAIKEN, KYO] }, {
      config: loadLock("tag"),
      gameConfig: { teamMode: "turns", rounds: 9 },
    });
    expect(valueOf(args, "-tmode1")).toBe("3");
    expect(valueOf(args, "-rounds")).not.toBe("9");
  });

  it("uses the lock's teamMode as-is when no official selection matches", async () => {
    // A custom selection config is still valid, it just isn't one of the
    // engine's registered ones - so there's no tag to check the mode against.
    const config = JSON.parse(JSON.stringify(rosterConfig)) as RosterLockV1Config;
    // 1-2 picks isn't any of the four registered counts, so it hashes to
    // something officialSelections has never heard of.
    config.selection.piece.character.validation.count = [1, 2];
    const args = await buildArgs({ alice: [KFM, BAIKEN], bob: [KYO, KFM_ZSS] }, {
      config, lockGameConfig: { teamMode: "turns" },
    });
    expect(valueOf(args, "-tmode1")).toBe("2");
  });

  it("rejects \"simul\" pinned in the lock's gameConfig", async () => {
    await expect(buildArgs({ alice: [KFM], bob: [KYO] }, { lockGameConfig: { teamMode: "simul" } }))
      .rejects.toThrow(/doesn't support "simul" team mode yet/);
  });

  it("rejects a selection config officially tagged \"simul\"", async () => {
    // No published simul lock (ikemen-go doesn't support the mode) - re-tag the tag lock's entry.
    const config = loadLock("tag");
    config.engine.officialSelections = config.engine.officialSelections!.map(
      (entry) => entry.tag === "tag" ? { ...entry, tag: "simul" } : entry
    );
    await expect(buildArgs({ alice: [KFM, BAIKEN], bob: [KYO, KFM_ZSS] }, { config }))
      .rejects.toThrow(/doesn't support "simul" team mode yet/);
  });

  it("rejects \"single\" with more than one character picked", async () => {
    await expect(buildArgs({ alice: [KFM, BAIKEN], bob: [KYO] }, { lockGameConfig: { teamMode: "single" } }))
      .rejects.toThrow(/"single" team mode expects exactly 1 character.*player "alice" has 2/);
  });
});

describe("buildIkemenArgs - slot numbering", () => {
  it("interleaves slots by side, because Ikemen derives the side from parity", async () => {
    const args = await buildArgs({ alice: [KFM, BAIKEN], bob: [KYO, KFM_ZSS] }, { config: loadLock("tag") });
    // Odd slots are side 1 (alice), even are side 2 (bob) - main.f_playerSide.
    expect(valueOf(args, "-p1")).toContain("kfm.def");
    expect(valueOf(args, "-p3")).toContain("kfm_thunder.def");
    expect(valueOf(args, "-p2")).toContain("kfm_shadow.def");
    expect(valueOf(args, "-p4")).toContain("kfm_zss.def");
  });

  it("keeps a full 4v4 inside -p1..-p8", async () => {
    const four = [KFM, BAIKEN, KYO, KFM_ZSS];
    const args = await buildArgs({ alice: four, bob: four }, { config: loadLock("tag") });
    expect(args.filter((a) => /^-p\d+$/.test(a)).sort())
      .toEqual(["-p1", "-p2", "-p3", "-p4", "-p5", "-p6", "-p7", "-p8"]);
  });

  it("rejects more characters than Ikemen's MaxSimul", async () => {
    const five = [KFM, BAIKEN, KYO, KFM_ZSS, "@elecbyte/kung-fu-man-720"];
    await expect(buildArgs({ alice: five, bob: [KYO] })).rejects.toThrow(/at most 4 characters per side/);
  });
});

describe("buildIkemenArgs - match settings", () => {
  it("passes the lock's gameConfig round time and round count", async () => {
    const args = await buildArgs({ alice: [KFM], bob: [KYO] }, { lockGameConfig: { roundTime: 60, rounds: 1 } });
    expect(valueOf(args, "-time")).toBe("60");
    expect(valueOf(args, "-rounds")).toBe("1");
  });

  it("falls back to the plugin's defaults for a lock without gameConfig", async () => {
    const config = JSON.parse(JSON.stringify(rosterConfig)) as RosterLockV1Config;
    delete config.gameConfig;
    const args = await buildArgs({ alice: [KFM], bob: [KYO] }, { config });
    expect(valueOf(args, "-time")).toBe("-1");
    expect(valueOf(args, "-rounds")).toBe("3");
  });

  it("refuses to start on gameConfig values outside the plugin's schema", async () => {
    await expect(buildArgs({ alice: [KFM], bob: [KYO] }, { lockGameConfig: { rounds: 0 } }))
      .rejects.toThrow(/gameConfig\.rounds/);
  });
});

describe("buildIkemenArgs - motif", () => {
  it("leaves the install's own motif alone when the roster lists none", async () => {
    expect(await buildArgs({ alice: [KFM], bob: [KYO] }, { motifs: [] })).not.toContain("-r");
  });

  it("points -r at the roster motif's system.def", async () => {
    const args = await buildArgs({ alice: [KFM], bob: [KYO] }, { motifs: ["@elecbyte/mugen1"] });
    expect(valueOf(args, "-r")).toBe(join(folderFor("@elecbyte/mugen1"), "system.def"));
  });

  it("rejects a roster with more than one motif", async () => {
    await expect(buildArgs({ alice: [KFM], bob: [KYO] }, { motifs: ["@a/one", "@a/two"] }))
      .rejects.toThrow(/one motif per match.*lists 2/);
  });
});

describe("buildIkemenArgs - result logging", () => {
  it("passes -log so a match's result can be read back after it ends", async () => {
    const args = await buildArgs({ alice: [KFM], bob: [KYO] });
    expect(valueOf(args, "-log")).toBe(LOG_PATH);
  });
});

describe("buildIkemenArgs - connection", () => {
  it("passes -ip with an empty value for the host, so Ikemen actually listens", async () => {
    // Ikemen's own -h output: "-ip <hostip> Connect to <hostip> for netplay;
    // leave blank for host" - omitting the flag entirely (not the same
    // thing) means Ikemen never engages netplay at all.
    const args = await buildArgs({ alice: [KFM], bob: [KYO] });
    expect(valueOf(args, "-ip")).toBe("");
    expect(valueOf(args, "-setport")).toBe("7500");
  });

  it("passes -ip for a client, using the resolved host address", async () => {
    const args = await buildArgs({ alice: [KFM], bob: [KYO] }, {
      connection: { party: "client", port: 7500, hostIp: "10.0.0.5" },
    });
    expect(valueOf(args, "-ip")).toBe("10.0.0.5");
    expect(valueOf(args, "-setport")).toBe("7500");
  });
});

describe("buildIkemenArgs - failures", () => {
  it("names the piece missing a defName rather than building a bad path", async () => {
    const config = JSON.parse(JSON.stringify(rosterConfig)) as RosterLockV1Config;
    const piece = config.rosters.character.find((p) => p.id === KFM)!;
    delete piece.pathVariables.defName;
    await expect(buildArgs({ alice: [KFM], bob: [KYO] }, { config }))
      .rejects.toThrow(/character\/@elecbyte\/kung-fu-man to set a "defName" path variable/);
  });

  it("rejects a defName that would escape the piece folder", async () => {
    const config = JSON.parse(JSON.stringify(rosterConfig)) as RosterLockV1Config;
    config.rosters.character.find((p) => p.id === KFM)!.pathVariables.defName = "../../etc/passwd";
    await expect(buildArgs({ alice: [KFM], bob: [KYO] }, { config }))
      .rejects.toThrow(/expects "defName" to be a bare file name/);
  });

  it("reports a piece that isn't in the roster", async () => {
    await expect(buildArgs({ alice: ["@elecbyte/not-downloaded"], bob: [KYO] }))
      .rejects.toThrow(/No roster entry for character\/@elecbyte\/not-downloaded/);
  });

  it("rejects a side with no characters", async () => {
    await expect(buildArgs({ alice: [], bob: [KYO] })).rejects.toThrow(/no characters selected/);
  });

  it("rejects anything other than two sides", async () => {
    await expect(buildArgs({ alice: [KFM] })).rejects.toThrow(/only supports 2-side matches/);
    await expect(buildArgs({ alice: [KFM], bob: [KYO], carol: [BAIKEN] }))
      .rejects.toThrow(/only supports 2-side matches/);
  });
});

describe("the mugen example config", () => {
  it("gives every character and stage a defName naming a real .def", () => {
    for(const pieceType of ["character", "stage"]){
      const pieces = rosterConfig.rosters[pieceType];
      expect(pieces.length).toBeGreaterThan(0);
      for(const piece of pieces){
        expect(piece.pathVariables.defName, `${pieceType}/${piece.id}`).toBeTruthy();
      }
    }
  });

  it("declares defName on both piece types so the globs can use it", () => {
    for(const pieceType of ["character", "stage"]){
      expect(rosterConfig.engine.pieceDefinitions[pieceType].pathVariables).toContain("defName");
    }
  });

  it("pins the definition asset to exactly one file", () => {
    for(const pieceType of ["character", "stage"]){
      const definition = rosterConfig.engine.pieceDefinitions[pieceType].assets
        .find((a) => a.name === "definition")!;
      expect(definition.count).toBe(1);
      expect(definition.glob).toEqual(["<defName>.def"]);
    }
  });
});
