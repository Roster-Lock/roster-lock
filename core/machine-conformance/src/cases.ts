// Inputs for the deterministic checks. Each one is sent to the adapter and to
// the TS reference, and the answers must match. Cases are chosen for the
// places a second implementation is most likely to differ (see the "Known
// divergences" and 2.2 notes in docs/v2/room-protocol-v1.md).

import type {
  RosterLockV1Config, SelectedPiece, UserSelection, GameControlledSelections, ScriptPurposeInput,
} from "@roster-lock/types";
import type { JsonValue, PieceFileInput, PrngCall, UserInputs } from "./adapter-protocol.js";

// ---------------------------------------------------------------- JSON values

// `rejectable`: not valid Unicode, so implementations whose strings can't
// hold it (Rust, Go, ...) may reject it instead of matching JS's output.
export const JSON_VALUES: Array<{ name: string, value: JsonValue, rejectable?: boolean }> = [
  { name: "null", value: null },
  { name: "booleans", value: [true, false] },
  { name: "integers", value: [0, 1, -1, 42, 9007199254740991, -9007199254740991] },
  { name: "empty containers", value: { a: [], b: {}, c: [{}], d: [[]] } },
  { name: "plain string", value: "hello" },
  { name: "escapes", value: "quote\" backslash\\ slash/ \b\f\n\r\t" },
  { name: "control characters", value: "\u0000\u0001\u001f\u007f" },
  { name: "line separators", value: "  " },
  { name: "non-ASCII text", value: "héllo wörld 日本語 😀" },
  { name: "lone surrogate", value: "\ud800", rejectable: true },
  { name: "key order: ASCII", value: { b: 1, a: 2, B: 3, A: 4, "1": 5, "10": 6, "2": 7, "": 8, _: 9, "~": 10 } },
  { name: "key order: non-ASCII", value: { "é": 1, "e": 2, "日": 3, "z": 4 } },
  // UTF-16 code unit order puts U+1F600 (surrogates D83D DE00) before U+E000,
  // UTF-8 byte order puts it after - the 2.2 trap for non-JS implementations.
  { name: "key order: UTF-16 vs UTF-8", value: { "": 1, "😀": 2, "￿": 3, "퟿": 4 } },
  { name: "nested", value: { z: { y: [3, { x: 1, w: [2, { v: null }] }] }, a: "first" } },
  { name: "room auth message", value: { service: "room-ws", roomId: "3f1b2c1e-0000-4000-8000-000000000000", publicKey: "ab".repeat(32), timestamp: 1765000000000 } },
];

// ---------------------------------------------------------------- piece files

function file(path: string, classification: PieceFileInput["classification"], content: string | Uint8Array): PieceFileInput {
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
  return { path, classification, contentBase64: Buffer.from(bytes).toString("base64") };
}

export const PIECE_FILE_SETS: Array<{ name: string, files: Array<PieceFileInput> }> = [
  { name: "no files", files: [] },
  { name: "one file per classification", files: [
    file("logic.json", "logic", "{\"hp\":100}"),
    file("sprite.png", "media", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255])),
    file("README.md", "doc", "# Hero"),
  ] },
  { name: "path normalization (./ and backslashes)", files: [
    file("./moves\\punch.json", "logic", "punch"),
    file("././moves/kick.json", "logic", "kick"),
  ] },
  { name: "path sort order", files: [
    file("b.json", "logic", "b"), file("a.json", "logic", "a"), file("B.json", "logic", "B"),
    file("a/b.json", "logic", "ab"), file("a.b.json", "logic", "a.b"), file("10.json", "logic", "10"), file("9.json", "logic", "9"),
  ] },
  { name: "non-ASCII paths (UTF-16 order)", files: [
    file(".json", "media", "e000"), file("😀.json", "media", "emoji"), file("é.json", "media", "e-acute"),
  ] },
  { name: "empty file", files: [file("empty.bin", "media", "")] },
];

// ---------------------------------------------------------------- a lock

export const SWORD: SelectedPiece = { id: "sword", required: {} };
export const STAFF: SelectedPiece = { id: "staff", required: {} };
export const HERO: SelectedPiece = { id: "hero", required: { weapon: { mandatory: [SWORD], selectable: [] } } };
export const HERO_WITH_STAFF: SelectedPiece = { id: "hero", required: { weapon: { mandatory: [SWORD], selectable: [STAFF] } } };
export const MAGE: SelectedPiece = { id: "mage", required: { weapon: { mandatory: [], selectable: [STAFF] } } };
export const KNIGHT: SelectedPiece = { id: "knight", required: { weapon: { mandatory: [SWORD], selectable: [] } } };
export const stage = (id: string): SelectedPiece => ({ id, required: {} });

function rosterPiece(id: string, requiredPieces: Record<string, { expected: Array<string>, selectable: boolean }> = {}){
  return {
    id,
    version: { logic: id + "-logic", media: id + "-media", docs: id + "-docs" },
    humanInfo: { name: id, author: "conformance", url: "https://example.com/" + id },
    downloadSources: [],
    pathVariables: {},
    requiredPieces,
  };
}

export const SCRIPTS: Record<string, string> = {
  // Every user's stage picks pooled, one drawn with the seeded RNG.
  "merge/random-stage.lua": `
    function main()
      local pool = {}
      for _, user in ipairs(users) do
        for _, piece in ipairs(selection[user]) do table.insert(pool, piece) end
      end
      return { pool[math.random(#pool)] }
    end`,
  // Rebuilds each piece from scratch, so empty lists come back as Lua's
  // ambiguous {} - exercises the empty-container normalization.
  "merge/rebuild-characters.lua": `
    function main()
      local out = {}
      for _, user in ipairs(users) do
        local list = {}
        for _, piece in ipairs(selection[user]) do
          local weapon = piece.required.weapon
          local mandatory = {}
          for _, m in ipairs(weapon.mandatory) do table.insert(mandatory, { id = m.id, required = {} }) end
          table.insert(list, { id = piece.id, required = { weapon = { mandatory = mandatory, selectable = {} } } })
        end
        out[user] = list
      end
      return out
    end`,
  "validate/power-limit.lua": `
    local limits = require("../lib/limits.lua")
    function main()
      local total = 0
      for _, piece in ipairs(selection) do
        total = total + getPieceMeta(pieceType, piece.id).power
      end
      if total > limits.maxPower then return { false, "too strong: " .. total } end
      return true
    end`,
  "lib/limits.lua": `return { maxPower = 5 }`,
  "lib/nested.lua": `local limits = require("limits") local values = require("../data/values.json") return { limits.maxPower, values.base }`,
  "lib/side-effect.lua": `loads = (loads or 0) + 1`,
  "lib/spin.lua": `while true do end`,
  "lib/cycle-a.lua": `return require("cycle-b.lua")`,
  "lib/cycle-b.lua": `return require("cycle-a.lua")`,
  "data/values.json": `{ "base": 41, "tags": ["a", "b"] }`,
  "validate/no-mirror.lua": `
    function main()
      local seen = {}
      for _, user in ipairs(users) do
        for _, piece in ipairs(selection.character[user]) do
          if seen[piece.id] then return "mirror match: " .. piece.id end
          seen[piece.id] = true
        end
      end
      return nil
    end`,
};

export function makeLock(options: {
  stage?: RosterLockV1Config["selection"]["piece"][string],
  character?: RosterLockV1Config["selection"]["piece"][string],
  globalValidation?: Array<{ src: string }>,
} = {}): RosterLockV1Config {
  return {
    configIdentity: { namespace: "roster-lock", purpose: "lock", version: 1 },
    author: "conformance",
    title: "Machine Conformance",
    version: "1.0.0",
    engine: {
      name: "conformance-engine",
      version: "1.0.0",
      pieceDefinitions: {
        character: { selectionStrategy: "personal", requires: ["weapon"], pathVariables: [], assets: [] },
        weapon: { selectionStrategy: "on demand", requires: [], pathVariables: [], assets: [] },
        stage: { selectionStrategy: "shared", requires: [], pathVariables: [], assets: [] },
      },
    },
    rosters: {
      character: [
        rosterPiece("hero", { weapon: { expected: ["sword"], selectable: true } }),
        rosterPiece("mage", { weapon: { expected: [], selectable: true } }),
        rosterPiece("knight", { weapon: { expected: ["sword"], selectable: false } }),
      ],
      weapon: [rosterPiece("sword"), rosterPiece("staff"), rosterPiece("bow")],
      stage: [rosterPiece("beach"), rosterPiece("mountain"), rosterPiece("forest"), rosterPiece("cave")],
    },
    selection: {
      piece: {
        character: options.character ?? {
          type: "normal",
          validation: { count: 1, unique: false, banList: [], customValidation: [] },
        },
        weapon: { type: "unselectable" },
        stage: options.stage ?? {
          type: "normal",
          validation: { count: [1, 2], unique: true, banList: ["cave"], customValidation: [] },
          mergeAlgorithm: { src: "merge/random-stage.lua" },
        },
      },
      globalValidation: options.globalValidation ?? [],
      scriptDictionary: Object.fromEntries(Object.entries(SCRIPTS).map(([path, content]) => [path, { content }])),
    },
    pieceMeta: {
      character: { schema: {}, defaultMeta: { power: 1 }, values: { hero: { power: 3 }, knight: { power: 4 } } },
    },
  } as RosterLockV1Config;
}

// ---------------------------------------------------------------- selections

const PK_A = "a1".repeat(32);
const PK_B = "b2".repeat(32);
const SEED_A = "0f".repeat(16);
const SEED_B = "f0".repeat(16);

function inputs(entries: Array<[string, UserSelection, string]>): UserInputs {
  return Object.fromEntries(entries.map(([playerId, userSelection, randomSeed]) => [playerId, { userSelection, randomSeed }]));
}

export const SELECTION_CASES: Array<{
  name: string,
  config: RosterLockV1Config,
  gameControlled?: GameControlledSelections,
  userInputs: UserInputs,
}> = [
  {
    name: "two machines, personal characters, shared stage merged by script",
    config: makeLock(),
    userInputs: inputs([
      [`${PK_A}:0`, { character: [HERO], stage: [stage("beach"), stage("forest")] }, SEED_A],
      [`${PK_B}:0`, { character: [MAGE], stage: [stage("mountain")] }, SEED_B],
    ]),
  },
  {
    name: "two players on one machine share its seed",
    config: makeLock(),
    userInputs: inputs([
      [`${PK_A}:0`, { character: [HERO], stage: [stage("beach")] }, SEED_A],
      [`${PK_A}:1`, { character: [KNIGHT], stage: [stage("forest")] }, SEED_A],
      [`${PK_B}:0`, { character: [MAGE], stage: [stage("mountain")] }, SEED_B],
    ]),
  },
  {
    name: "player ids are sorted, not taken in insertion order",
    config: makeLock(),
    userInputs: inputs([
      [`${PK_B}:0`, { character: [MAGE], stage: [stage("mountain")] }, SEED_B],
      [`${PK_A}:0`, { character: [HERO], stage: [stage("beach"), stage("forest")] }, SEED_A],
    ]),
  },
  {
    name: "mandatory piece type: every machine gets the whole roster, requirements resolved",
    config: (() => {
      const lock = makeLock();
      lock.engine.pieceDefinitions["motif"] = {
        selectionStrategy: "mandatory", requires: ["weapon"], pathVariables: [], assets: [],
      };
      lock.rosters["motif"] = [
        rosterPiece("classic", { weapon: { expected: ["bow"], selectable: false } }),
        rosterPiece("modern", { weapon: { expected: [], selectable: false } }),
      ];
      lock.selection.piece["motif"] = { type: "unselectable" };
      return lock;
    })(),
    userInputs: inputs([
      [`${PK_A}:0`, { character: [HERO], stage: [stage("beach")] }, SEED_A],
      [`${PK_B}:0`, { character: [MAGE], stage: [stage("mountain")] }, SEED_B],
    ]),
  },
  {
    name: "optional selectable weapon",
    config: makeLock(),
    userInputs: inputs([
      [`${PK_A}:0`, { character: [HERO_WITH_STAFF], stage: [stage("beach")] }, SEED_A],
      [`${PK_B}:0`, { character: [MAGE], stage: [stage("beach")] }, SEED_B],
    ]),
  },
  {
    name: "merge script result with empty lists is normalized",
    config: makeLock({
      character: {
        type: "normal",
        validation: { count: 1, unique: false, banList: [], customValidation: [] },
        mergeAlgorithm: { src: "merge/rebuild-characters.lua" },
      },
    }),
    userInputs: inputs([
      [`${PK_A}:0`, { character: [HERO], stage: [stage("beach")] }, SEED_A],
      [`${PK_B}:0`, { character: [MAGE], stage: [stage("forest")] }, SEED_B],
    ]),
  },
  {
    name: "custom validation script with require and piece meta (passes)",
    config: makeLock({
      character: {
        type: "normal",
        validation: { count: [1, 2], unique: false, banList: [], customValidation: [{ src: "validate/power-limit.lua" }] },
      },
    }),
    userInputs: inputs([
      [`${PK_A}:0`, { character: [HERO, MAGE], stage: [stage("beach")] }, SEED_A],
      [`${PK_B}:0`, { character: [MAGE], stage: [stage("beach")] }, SEED_B],
    ]),
  },
  {
    name: "custom validation script rejects",
    config: makeLock({
      character: {
        type: "normal",
        validation: { count: [1, 2], unique: false, banList: [], customValidation: [{ src: "validate/power-limit.lua" }] },
      },
    }),
    userInputs: inputs([
      [`${PK_A}:0`, { character: [HERO, KNIGHT], stage: [stage("beach")] }, SEED_A],
      [`${PK_B}:0`, { character: [MAGE], stage: [stage("beach")] }, SEED_B],
    ]),
  },
  {
    name: "global validation passes",
    config: makeLock({ globalValidation: [{ src: "validate/no-mirror.lua" }] }),
    userInputs: inputs([
      [`${PK_A}:0`, { character: [HERO], stage: [stage("beach")] }, SEED_A],
      [`${PK_B}:0`, { character: [MAGE], stage: [stage("beach")] }, SEED_B],
    ]),
  },
  {
    name: "global validation rejects",
    config: makeLock({ globalValidation: [{ src: "validate/no-mirror.lua" }] }),
    userInputs: inputs([
      [`${PK_A}:0`, { character: [HERO], stage: [stage("beach")] }, SEED_A],
      [`${PK_B}:0`, { character: [HERO], stage: [stage("beach")] }, SEED_B],
    ]),
  },
  {
    name: "preselected stage",
    config: makeLock({ stage: { type: "preselected", pieces: [stage("forest")] } }),
    userInputs: inputs([
      [`${PK_A}:0`, { character: [HERO] }, SEED_A],
      [`${PK_B}:0`, { character: [MAGE] }, SEED_B],
    ]),
  },
  {
    name: "game-controlled characters and stage",
    config: makeLock({ character: { type: "game-controlled" }, stage: { type: "game-controlled" } }),
    gameControlled: {
      character: { [`${PK_A}:0`]: [KNIGHT], [`${PK_B}:0`]: [MAGE] },
      stage: [stage("mountain")],
    },
    userInputs: inputs([[`${PK_A}:0`, {}, SEED_A], [`${PK_B}:0`, {}, SEED_B]]),
  },
  {
    name: "game-controlled missing a player",
    config: makeLock({ character: { type: "game-controlled" } }),
    gameControlled: { character: { [`${PK_A}:0`]: [KNIGHT] } },
    userInputs: inputs([
      [`${PK_A}:0`, { stage: [stage("beach")] }, SEED_A],
      [`${PK_B}:0`, { stage: [stage("beach")] }, SEED_B],
    ]),
  },
  {
    name: "rejects a banned piece",
    config: makeLock(),
    userInputs: inputs([
      [`${PK_A}:0`, { character: [HERO], stage: [stage("cave")] }, SEED_A],
      [`${PK_B}:0`, { character: [MAGE], stage: [stage("beach")] }, SEED_B],
    ]),
  },
  {
    name: "rejects a duplicate when unique",
    config: makeLock(),
    userInputs: inputs([
      [`${PK_A}:0`, { character: [HERO], stage: [stage("beach"), stage("beach")] }, SEED_A],
      [`${PK_B}:0`, { character: [MAGE], stage: [stage("beach")] }, SEED_B],
    ]),
  },
  {
    name: "rejects the wrong count",
    config: makeLock(),
    userInputs: inputs([
      [`${PK_A}:0`, { character: [HERO, MAGE], stage: [stage("beach")] }, SEED_A],
      [`${PK_B}:0`, { character: [MAGE], stage: [stage("beach")] }, SEED_B],
    ]),
  },
  {
    name: "rejects a piece not in the roster",
    config: makeLock(),
    userInputs: inputs([
      [`${PK_A}:0`, { character: [{ id: "ghost", required: { weapon: { mandatory: [], selectable: [] } } }], stage: [stage("beach")] }, SEED_A],
      [`${PK_B}:0`, { character: [MAGE], stage: [stage("beach")] }, SEED_B],
    ]),
  },
  {
    name: "rejects a wrong mandatory requirement",
    config: makeLock(),
    userInputs: inputs([
      [`${PK_A}:0`, { character: [{ id: "hero", required: { weapon: { mandatory: [STAFF], selectable: [] } } }], stage: [stage("beach")] }, SEED_A],
      [`${PK_B}:0`, { character: [MAGE], stage: [stage("beach")] }, SEED_B],
    ]),
  },
  {
    name: "rejects a selectable weapon on a piece that doesn't allow one",
    config: makeLock(),
    userInputs: inputs([
      [`${PK_A}:0`, { character: [{ id: "knight", required: { weapon: { mandatory: [SWORD], selectable: [STAFF] } } }], stage: [stage("beach")] }, SEED_A],
      [`${PK_B}:0`, { character: [MAGE], stage: [stage("beach")] }, SEED_B],
    ]),
  },
  {
    name: "rejects a missing piece type",
    config: makeLock(),
    userInputs: inputs([
      [`${PK_A}:0`, { character: [HERO] }, SEED_A],
      [`${PK_B}:0`, { character: [MAGE], stage: [stage("beach")] }, SEED_B],
    ]),
  },
];

// ---------------------------------------------------------------- PRNG

const PRNG_CALLS: Array<PrngCall> = [
  ...Array.from({ length: 10 }, (): PrngCall => ({ fn: "float" })),
  { fn: "int", min: 0, max: 10 },
  { fn: "int", min: 1, max: 2 },
  { fn: "int", min: 5, max: 5 },
  { fn: "int", min: -100, max: 100 },
  { fn: "shuffle", length: 0, offset: 0 },
  { fn: "shuffle", length: 1, offset: 0 },
  { fn: "shuffle", length: 10, offset: 0 },
  { fn: "shuffle", length: 6, offset: 1 },
  ...Array.from({ length: 5 }, (): PrngCall => ({ fn: "float" })),
];

const PRNG_PURPOSES: Array<{ name: string, purpose: ScriptPurposeInput }> = [
  { name: "piece-user-validation", purpose: { type: "piece-user-validation", pieceType: "character", userId: `${PK_A}:0`, input: [] } },
  { name: "piece-merge", purpose: { type: "piece-merge", pieceType: "stage", users: [`${PK_A}:0`], input: {} } },
  { name: "global-validation", purpose: { type: "global-validation", pieceTypes: ["character", "stage"], users: [`${PK_A}:0`], input: {} } },
];

const SEED_LISTS: Array<{ name: string, seeds: Array<string> }> = [
  { name: "no seeds", seeds: [] },
  { name: "one seed", seeds: [SEED_A] },
  { name: "unsorted seeds", seeds: [SEED_B, SEED_A] },
  { name: "duplicate seeds (two players on one machine)", seeds: [SEED_A, SEED_B, SEED_A] },
];

export const PRNG_CASES = PRNG_PURPOSES.flatMap(({ name: purposeName, purpose }) => (
  SEED_LISTS.map(({ name, seeds }) => ({
    name: `${purposeName}, ${name}`, config: makeLock(), purpose, randomSeeds: seeds, calls: PRNG_CALLS,
  }))
)).concat([{
  name: "randomInt with min > max fails",
  config: makeLock(),
  purpose: PRNG_PURPOSES[0].purpose,
  randomSeeds: [SEED_A],
  calls: [{ fn: "int", min: 3, max: 1 }],
}]);

// ---------------------------------------------------------------- scripts

// Each script is run as "conformance.lua" with a piece-user-validation
// purpose (so `selection` is a SelectedPiece list), and its raw return value
// compared. Covers how Lua values become JSON.
const VALIDATION_PURPOSE: ScriptPurposeInput = {
  type: "piece-user-validation", pieceType: "character", userId: `${PK_A}:0`, input: [HERO, MAGE],
};

export const SCRIPT_CASES: Array<{ name: string, source: string, purpose?: ScriptPurposeInput, method?: string }> = [
  { name: "returns true", source: "function main() return true end" },
  { name: "returns false", source: "function main() return false end" },
  { name: "returns nil", source: "function main() return nil end" },
  { name: "returns a fail tuple", source: `function main() return { false, "no" } end` },
  { name: "returns a string", source: `function main() return "reason" end` },
  { name: "returns an integer", source: "function main() return 42 end" },
  { name: "returns a whole float", source: "function main() return 2.0 end" },
  { name: "returns an empty table", source: "function main() return {} end" },
  { name: "returns a sequence", source: "function main() return { 1, 2, 3 } end" },
  { name: "returns a sequence assigned out of order", source: "function main() local t = {} t[3] = 'c' t[1] = 'a' t[2] = 'b' return t end" },
  { name: "returns a table with a gap", source: "function main() return { [1] = 'a', [3] = 'b' } end" },
  { name: "returns a string-keyed table", source: "function main() return { b = 1, a = { c = true } } end" },
  { name: "returns a mixed table", source: "function main() return { 'x', key = 'y' } end" },
  { name: "returns the input unchanged", source: "function main() return selection end" },
  { name: "reads the input", source: "function main() return { selection[1].id, selection[1].required.weapon.mandatory[1].id, #selection } end" },
  { name: "sees its purpose globals", source: "function main() return { scriptPurpose, pieceType } end" },
  // Fractional numbers can't leave a script, so the float is scaled to an integer.
  { name: "uses math.random", source: "function main() return { math.floor(math.random() * 1e9), math.type(math.random()), math.random(10), math.random(3, 7) } end" },
  { name: "pairs visits keys in a defined order", source: "function main() local t = { z = 1, a = 2, ['b2:0'] = 3, ['a1:0'] = 4, [10] = 5, [2] = 6, [true] = 7, [false] = 8, B = 9 } local order = {} for k in pairs(t) do order[#order + 1] = tostring(k) end return order end" },
  { name: "next walks the same order", source: "function main() local t = { c = 1, a = 2, b = 3 } local order, k = {}, next(t) while k ~= nil do order[#order + 1] = k k = next(t, k) end return order end" },
  { name: "pairs over the input selection", source: "function main() local seen = {} for k, v in pairs(selection[1].required) do seen[#seen + 1] = k end return seen end" },
  { name: "tostring hides addresses", source: "function main() return { tostring({}), tostring(print), tostring(1), tostring(2.5) } end" },
  { name: "has no package, collectgarbage or debug", source: "function main() return { package == nil, collectgarbage == nil, debug == nil } end" },
  { name: "loads text chunks only", source: "function main() local f, err = load(string.dump(function() return 1 end)) return { f == nil, load('return 40 + 2')() } end" },
  { name: "can't catch the gas error and keep running", source: "function main() while true do pcall(function() while true do end end) end end" },
  { name: "fails on a fractional result", source: "function main() return 1.5 end" },
  { name: "returns integers for whole floats and keeps empty input arrays", source: "function main() return { 2.0, selection[2].required.weapon.mandatory, {} } end" },
  { name: "uses shuffleIndexes", source: "function main() return shuffleIndexes(5) end" },
  { name: "reads available pieces", source: "function main() return getAvailablePieces('character') end" },
  { name: "reads piece meta", source: "function main() return { getPieceMeta('character', 'hero'), getPieceMeta('character', 'mage') } end" },
  { name: "can't read unrelated piece types", source: "function main() return getAvailablePieces('stage') end" },
  { name: "uses a different entry method", source: "function check() return 'from check' end", method: "check" },
  { name: "math.random(m) covers 1..m", source: "function main() local seen = {} for i = 1, 200 do seen[math.random(3)] = true end return { seen[1] == true, seen[2] == true, seen[3] == true } end" },
  { name: "math.random(m, n) covers m..n", source: "function main() local lo, hi = 99, -99 for i = 1, 300 do local r = math.random(-2, 2) lo = math.min(lo, r) hi = math.max(hi, r) end return { lo, hi } end" },
  { name: "math.random accepts whole floats", source: "function main() return math.random(4.0) end" },
  { name: "math.random(0) fails", source: "function main() return math.random(0) end" },
  { name: "math.random with a fraction fails", source: "function main() return math.random(2.5) end" },
  { name: "math.random with an empty interval fails", source: "function main() return math.random(5, 4) end" },
  { name: "requires a script", source: "local limits = require('lib/limits.lua') function main() return limits.maxPower end" },
  { name: "requires without the extension", source: "local limits = require('lib/limits') function main() return limits.maxPower end" },
  { name: "requires nested scripts and a config, relative to each file", source: "local nested = require('lib/nested.lua') function main() return nested end" },
  { name: "runs a module once and caches nil as true", source: "local a = require('lib/side-effect.lua') local b = require('lib/side-effect.lua') function main() return { a, b, loads } end" },
  { name: "fails on a missing require", source: "local m = require('lib/missing.lua') function main() return m end" },
  { name: "fails on a require above the script root", source: "local m = require('../outside.lua') function main() return m end" },
  { name: "fails on a circular require", source: "local m = require('lib/cycle-a.lua') function main() return m end" },
  { name: "counts required code toward the gas limit", source: "require('lib/spin.lua') function main() return 1 end" },
  { name: "fails on a runtime error", source: "function main() local x = nil return x.y end" },
  { name: "fails when main is missing", source: "function other() return true end" },
  { name: "fails when math.randomseed is called", source: "function main() math.randomseed(1) return true end" },
  { name: "has no io or os", source: "function main() return { io == nil, os == nil, dofile == nil, loadfile == nil } end" },
  { name: "fails when it exceeds the gas limit", source: "function main() while true do end end" },
];

export const SCRIPT_RANDOM_SEEDS = [SEED_A, SEED_B];

export function scriptConfig(source: string): RosterLockV1Config {
  const config = makeLock();
  config.selection.scriptDictionary["conformance.lua"] = { content: source };
  return config;
}

// ---------------------------------------------------------------- TS/JS script globals

// Script runners only have to agree on what the shared library gives them
// (rust-sdk 5.2): the inputs, the seeded RNG, piece meta and what an import
// resolves to. Engine-specific behaviour (gas use, error text, number
// formatting) isn't compared, so floats are scaled to integers. Each case runs
// as "conformance.<ext>" for every TS/JS extension the adapter has.
const TS_SCRIPTS: Record<string, string> = {
  "ts/lib/limits.ts": `export const maxPower: number = 5;`,
  "ts/lib/nested.js": `import { maxPower } from "./limits"; import values from "../../data/values.json"; export default [maxPower, values.base];`,
  "ts/lib/index.ts": `export const fromIndex = "index";`,
};

const PURPOSES: Record<string, ScriptPurposeInput> = {
  "piece-user-validation": VALIDATION_PURPOSE,
  "piece-merge": { type: "piece-merge", pieceType: "stage", users: [`${PK_A}:0`, `${PK_B}:0`], input: { [`${PK_A}:0`]: [stage("beach")], [`${PK_B}:0`]: [stage("forest")] } },
  "global-validation": { type: "global-validation", pieceTypes: ["character", "stage"], users: [`${PK_A}:0`], input: { [`${PK_A}:0`]: { character: [HERO], stage: [stage("beach")] } } },
};

export const TS_GLOBALS_CASES: Array<{ name: string, source: string, purpose?: ScriptPurposeInput, method?: string }> = [
  ...Object.entries(PURPOSES).map(([name, purpose]) => ({
    name: `sees its ${name} globals`,
    purpose,
    source: `function main() {
      const g: any = globalThis;
      return [scriptPurpose, g.pieceType ?? null, g.pieceTypes ?? null, g.users ?? null, selection];
    }`,
  })),
  {
    name: "draws from the seeded RNG",
    source: `function main() {
      const scaled = (n: number) => Math.floor(n * 1e9);
      return [scaled(Math.random()), scaled(randomFloat()), randomInt(0, 10), randomInt(-5, 5), randomInt(3, 3), shuffleIndexes(6), shuffleIndexes(0)];
    }`,
  },
  { name: "randomInt with min > max fails", source: `function main() { return randomInt(3, 1); }` },
  { name: "reads piece meta", source: `function main() { return [getPieceMeta("character", "hero"), getPieceMeta("character", "mage")]; }` },
  { name: "reads available pieces", source: `function main() { return getAvailablePieces("character"); }` },
  { name: "can't read unrelated piece types", source: `function main() { return [getAvailablePieces("stage"), getPieceMeta("stage", "beach")]; }` },
  {
    name: "imports scripts and configs, relative to each file",
    source: `async function main() { const nested = await import("./ts/lib/nested.js"); return nested.default; }`,
  },
  {
    name: "imports a directory's index file and a module without its extension",
    source: `async function main() { const a = await import("./ts/lib"); const b = await import("/ts/lib/limits"); return [a.fromIndex, b.maxPower]; }`,
  },
  { name: "fails on a missing import", source: `async function main() { return (await import("./ts/lib/missing.ts")).default; }` },
  { name: "fails on an import above the script root", source: `async function main() { return (await import("../outside.ts")).default; }` },
  { name: "has no Date", source: `function main() { return typeof Date; }` },
  { name: "uses a different entry method", source: `function check() { return "from check"; }`, method: "check" },
  { name: "fails when main is missing", source: `function other() { return true; }` },
];

export function tsScriptConfig(source: string, extension: string): RosterLockV1Config {
  const config = makeLock();
  for(const [path, content] of Object.entries(TS_SCRIPTS)){
    config.selection.scriptDictionary[path] = { content };
  }
  config.selection.scriptDictionary[`conformance${extension}`] = { content: source };
  return config;
}

export { VALIDATION_PURPOSE };
