import { RosterLockEngineConfig, SuggestedSelection } from "@roster-lock/types";
import { CHARACTER_PIECE_TYPE, STAGE_PIECE_TYPE, MAX_CHARACTERS_PER_SIDE } from "../pieceTypes";

// The stage merge script: the most-picked stage wins, ties broken by the
// room's shared random. Kept byte-identical to
// examples/mugen/roster-locks/selection-scripts/democracy-random.js (which
// build-draft.sh installs) by test/engineConfig.test.ts.
export const DEMOCRACY_RANDOM_SCRIPT = `

function main(){
  // count each selected item
  let maximum = 0;
  const map = {};
  const bySelection = {};
  for(const user of users){
    const chosen = selection[user][0];
    const newValue = (map[chosen.id] || 0) + 1;
    map[chosen.id] = newValue;
    bySelection[chosen.id] = chosen;
    if(newValue > maximum) maximum = newValue;
  }

  // log("map:", map);

  // get all maximum
  const equalKeys = [];
  for(const [k, v] of Object.entries(map)){
    if(v === maximum){
      equalKeys.push(k);
    }
  }

  // if only one maximum, return it
  // (return the winning user's full selection, not a synthesized one, so
  // its required substructure - e.g. weather under stage - is preserved)
  if(equalKeys.length === 1){
    return [bySelection[equalKeys[0]]];
  }
  // if multiple, choose one at random
  const index = randomInt(0, equalKeys.length - 1);
  return [bySelection[equalKeys[index]]];
}
`;

function characters(count: number): SuggestedSelection {
  return {
    description: count === 1
      ? "One character each. For teamMode single."
      : `A team of ${count} characters each. For teamMode tag or turns.`,
    config: {
      type: "normal",
      validation: { count, unique: false, banList: [], customValidation: [] },
    },
    scriptDictionary: {},
  };
}

// engine.suggestedSelections - ready-made selection configs a roster author
// can start from. Every one fits at least one team mode (see teamMode.ts's
// TEAM_MODE_SELECTION_COUNTS); the lock's gameConfig.teamMode still has to be
// set to match, and validateGameConfig checks the pair whether or not the
// config came from here.
export const IKEMEN_SUGGESTED_SELECTIONS: NonNullable<RosterLockEngineConfig["suggestedSelections"]> = {
  [CHARACTER_PIECE_TYPE]: {
    "Single": characters(1),
    ...Object.fromEntries(
      Array.from({ length: MAX_CHARACTERS_PER_SIDE - 1 }, (_, i) => i + 2)
        .map((count) => [`Team of ${count}`, characters(count)])
    ),
  },
  [STAGE_PIECE_TYPE]: {
    "Vote": {
      description: "Everyone picks a stage; the most-picked one wins, ties broken at random.",
      config: {
        type: "normal",
        validation: { count: 1, unique: true, banList: [], customValidation: [] },
        mergeAlgorithm: { src: "democracy-random.js" },
      },
      scriptDictionary: { "democracy-random.js": { content: DEMOCRACY_RANDOM_SCRIPT } },
    },
  },
};
