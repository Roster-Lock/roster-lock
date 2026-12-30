// Node-free on purpose, like selectionValidation.ts: this is what the
// "./engine-config/portable" export serves, so a Cloudflare Worker (e.g. the
// roster-lock website, which builds rosters for this engine) can use the
// real engine config instead of a copy. ./index.ts adds IKEMEN_ENGINE_SHA,
// which needs node:crypto.
import { RosterLockEngineConfig } from "@roster-lock/types";
import {
  CHARACTER_PIECE_TYPE, STAGE_PIECE_TYPE, MOTIF_PIECE_TYPE, DEF_NAME_VARIABLE, MOTIF_DEFINITION_FILE,
} from "../pieceTypes";
import { gameConfigSchema } from "./gameConfigSchema";
import { IKEMEN_SUGGESTED_SELECTIONS } from "./suggestedSelections";

export { IKEMEN_SUGGESTED_SELECTIONS };
// The piece type and path variable names the config below uses, for code
// that works with this engine's pieces without the rest of the plugin.
export {
  CHARACTER_PIECE_TYPE, STAGE_PIECE_TYPE, MOTIF_PIECE_TYPE, DEF_NAME_VARIABLE, MOTIF_DEFINITION_FILE,
} from "../pieceTypes";

// The pieceDefinitions this plugin needs a roster's engine config to match,
// exactly (part of engineSha, see ./index.ts) - not just "character" and "stage"
// existing, but declaring the same defName path variable and the same asset
// shape, or buildArgs.ts's assumptions (a single <defName>.def, and
// everything Ikemen needs actually downloaded alongside it) don't hold.
//
// Deliberately kept in lockstep with examples/mugen/roster-locks/build-draft.sh
// by a test (test/engineConfig.test.ts) rather than by the build script
// importing this file - the script drives config-editor-cli's CLI surface
// piece by piece (the same way a real engine-config author would), and the
// test is what catches the two drifting apart.
export const IKEMEN_ENGINE_PIECE_DEFINITIONS: RosterLockEngineConfig["pieceDefinitions"] = {
  [CHARACTER_PIECE_TYPE]: {
    selectionStrategy: "personal",
    requires: [],
    pathVariables: [DEF_NAME_VARIABLE],
    assets: [
      // Exactly one file is *the* character def - see pieceTypes.ts on why
      // that can't be found by globbing for "the one .def" instead.
      { name: "definition", classification: "logic", count: 1, glob: [`<${DEF_NAME_VARIABLE}>.def`] },
      // intro/ending storyboards are their own .def files in the same folder,
      // resolved by Ikemen out of the character's own def - present in some
      // characters (kfm), absent in others (Baiken).
      { name: "storyboards", classification: "logic", count: [0, "*"], glob: ["intro.def", "ending.def"] },
      {
        name: "states", classification: "logic", count: [1, "*"],
        glob: ["**/*.cns", "**/*.cmd", "**/*.air", "**/*.const", "**/*.zss"],
      },
      { name: "movelist", classification: "logic", count: [0, "*"], glob: ["movelist.dat"] },
      { name: "sprites", classification: "media", count: [1, "*"], glob: ["**/*.sff"] },
      { name: "sounds", classification: "media", count: [0, "*"], glob: ["**/*.snd"] },
      { name: "palettes", classification: "media", count: [0, "*"], glob: ["**/*.act", "**/*.png", "**/*.bmp"] },
      { name: "docs", classification: "doc", count: [0, "*"], glob: ["**/*.txt"] },
    ],
  },
  [STAGE_PIECE_TYPE]: {
    selectionStrategy: "shared",
    requires: [],
    pathVariables: [DEF_NAME_VARIABLE],
    assets: [
      { name: "definition", classification: "logic", count: 1, glob: [`<${DEF_NAME_VARIABLE}>.def`] },
      { name: "sprites", classification: "media", count: [1, "*"], glob: ["**/*.sff"] },
      // Optional source art (e.g. PNGs spliced into the .sff via
      // utils/append-sff-sprites.js) kept alongside a piece for future edits.
      { name: "art", classification: "media", count: [0, "*"], glob: ["**/*.png"] },
      { name: "docs", classification: "doc", count: [0, "*"], glob: ["**/*.txt"] },
    ],
  },
  // A screenpack folder - system.def at its root, everything it references
  // (select/fight/storyboard defs, sprites, sounds, fonts) relative to it, which
  // is how Ikemen resolves them once -r points at that system.def. "mandatory":
  // a roster lists 0 or 1 of these and every player downloads it - see
  // pieceTypes.ts's MOTIF_PIECE_TYPE.
  [MOTIF_PIECE_TYPE]: {
    selectionStrategy: "mandatory",
    // Zero or one motif per match - the lock validator refuses a roster with more.
    count: [0, 1],
    requires: [],
    pathVariables: [],
    assets: [
      // Listed first so the root system.def lands here rather than in "screens"
      // (a file goes to the first asset whose glob matches it).
      { name: "definition", classification: "logic", count: 1, glob: [MOTIF_DEFINITION_FILE] },
      // select.def, fight.def, storyboards, font .defs, alternate system.defs in subfolders.
      { name: "screens", classification: "logic", count: [0, "*"], glob: ["**/*.def"] },
      { name: "scripts", classification: "logic", count: [0, "*"], glob: ["**/*.air", "**/*.lua", "**/*.zss"] },
      { name: "sprites", classification: "media", count: [1, "*"], glob: ["**/*.sff"] },
      {
        name: "sounds", classification: "media", count: [0, "*"],
        glob: ["**/*.snd", "**/*.wav", "**/*.mp3", "**/*.ogg", "**/*.flac"],
      },
      { name: "fonts", classification: "media", count: [0, "*"], glob: ["**/*.fnt", "**/*.ttf", "**/*.otf"] },
      { name: "images", classification: "media", count: [0, "*"], glob: ["**/*.png", "**/*.act", "**/*.bmp"] },
      { name: "docs", classification: "doc", count: [0, "*"], glob: ["**/*.txt", "**/*.md"] },
    ],
  },
};

// The whole engine section an Ikemen roster lock carries - what a config
// editor (or anyone writing a lock by hand) copies in as-is, and has to keep
// as-is: engineSha (./index.ts) is a hash of all of it. What a roster author
// decides lives outside the engine section: the lock's gameConfig (checked
// against this plugin's gameConfigSchema) and its selection config (checked by
// this plugin's own rules, never by whether it matches a suggestion).
export const IKEMEN_ENGINE_CONFIG: RosterLockEngineConfig = {
  name: "ikemen-go",
  version: "1.0.0",
  pieceDefinitions: IKEMEN_ENGINE_PIECE_DEFINITIONS,
  gameConfigSchema,
  suggestedSelections: IKEMEN_SUGGESTED_SELECTIONS,
};
