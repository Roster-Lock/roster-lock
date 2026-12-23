// The example's lock, built from the pieces in ../pieces: every piece's
// version (the TS calculatePieceVersion, as every Roster Lock tool computes
// it) and its download source on the folder-tar download provider.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { calculatePieceVersion } from "@roster-lock/shared";
import type { RosterLockV1Config } from "@roster-lock/types";
import { PIECES_DIR, PORTS } from "./paths.js";

export const DEFAULT_DOWNLOAD_URL = `http://localhost:${PORTS.download}`;

type Asset = RosterLockV1Config["engine"]["pieceDefinitions"][string]["assets"][number];
const asset = (name: string, classification: Asset["classification"], file: string): Asset =>
  ({ name, classification, count: 1, glob: [file] }) as Asset;

const PIECE_DEFINITIONS = {
  character: {
    selectionStrategy: "personal",
    requires: [],
    pathVariables: [],
    assets: [
      asset("stats", "logic", "stats.json"),
      asset("model", "media", "model.glb"),
      asset("skin", "media", "skin.json"),
      asset("select-sound", "media", "select.wav"),
      asset("attack-sound", "media", "attack.wav"),
      asset("hit-sound", "media", "hit.wav"),
      asset("profile", "media", "profile.png"),
    ],
  },
  stage: {
    selectionStrategy: "shared",
    requires: [],
    pathVariables: [],
    assets: [
      asset("model", "media", "stage.glb"),
      asset("info", "media", "stage.json"),
      asset("select-sound", "media", "select.wav"),
      asset("preview", "media", "preview.png"),
    ],
  },
} as RosterLockV1Config["engine"]["pieceDefinitions"];

// Each piece's picture, also embedded in the lock (humanInfo.image: a data
// URI) so a select screen can show it before the piece is downloaded.
const PICTURE: Record<string, string> = { character: "profile.png", stage: "preview.png" };

// Every player's stage pick pooled, one drawn with the room's shared random.
const RANDOM_STAGE = `
function main()
  local pool = {}
  for _, user in ipairs(users) do
    for _, piece in ipairs(selection[user]) do table.insert(pool, piece) end
  end
  return { pool[math.random(#pool)] }
end`;

async function piece(pieceType: string, id: string, downloadUrl: string) {
  const dir = join(PIECES_DIR, pieceType, id);
  const definition = PIECE_DEFINITIONS[pieceType]!;
  const files = new Map<string, { assets: Array<Asset> }>();
  for (const file of readdirSync(dir).sort()) {
    const match = definition.assets.find((a) => a.glob.includes(file));
    if (!match) throw new Error(`${pieceType}/${id}/${file} matches no asset`);
    files.set(file, { assets: [match] });
  }
  const version = await calculatePieceVersion(files, async (path) => {
    const bytes = new Uint8Array(readFileSync(join(dir, path)));
    return { byteSize: bytes.byteLength, stream: (async function* () { yield bytes; })() };
  });
  const name = pieceType === "character"
    ? JSON.parse(readFileSync(join(dir, "stats.json"), "utf8")).name
    : JSON.parse(readFileSync(join(dir, "stage.json"), "utf8")).name;
  const picture = join(dir, PICTURE[pieceType]!);
  const image = `data:image/png;base64,${readFileSync(picture).toString("base64")}`;
  if (image.length > 64 * 1024) throw new Error(`${picture} is over humanInfo.image's 64KB`);
  return {
    id,
    version,
    humanInfo: {
      name, author: "Roster Lock examples", url: "https://github.com/Roster-Lock/roster-lock/tree/main/examples/godot",
      image,
    },
    downloadSources: [`${downloadUrl}/pieces/${pieceType}/${id}.tar`],
    pathVariables: {},
    requiredPieces: {},
  };
}

async function roster(pieceType: string, downloadUrl: string) {
  const ids = readdirSync(join(PIECES_DIR, pieceType)).sort();
  return Promise.all(ids.map((id) => piece(pieceType, id, downloadUrl)));
}

export async function buildLock(downloadUrl = DEFAULT_DOWNLOAD_URL): Promise<RosterLockV1Config> {
  return {
  configIdentity: { namespace: "roster-lock", purpose: "lock", version: 1 },
  author: "Roster Lock examples",
  title: "Roster Lock Brawl",
  version: "1.0.0",
  engine: { name: "roster-lock-brawl", version: "1.0.0", pieceDefinitions: PIECE_DEFINITIONS },
  rosters: { character: await roster("character", downloadUrl), stage: await roster("stage", downloadUrl) },
  selection: {
    piece: {
      character: { type: "normal", validation: { count: 1, unique: false, banList: [], customValidation: [] } },
      stage: {
        type: "normal",
        validation: { count: 1, unique: true, banList: [], customValidation: [] },
        mergeAlgorithm: { src: "merge/random-stage.lua" },
      },
    },
    globalValidation: [],
    scriptDictionary: { "merge/random-stage.lua": { content: RANDOM_STAGE } },
  },
  pieceMeta: {},
  } as RosterLockV1Config;
}
