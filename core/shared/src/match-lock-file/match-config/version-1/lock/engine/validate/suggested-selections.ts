import { RosterLockV1Config, SuggestedSelection, UntrustedScriptRef } from "@roster-lock/types";
import { validateCount } from "../../../shared/count";
import { validateUntrustedScriptMethod } from "../../selection/validate/script";

type SuggestedSelections = NonNullable<RosterLockV1Config["engine"]["suggestedSelections"]>;

// engine.suggestedSelections - checked against the engine alone, never the
// lock's rosters or selection: a suggestion is written by the engine (or its
// game launcher plugin), which knows nothing about any one roster.
export function validateSuggestedSelections(
  suggestions: SuggestedSelections,
  engine: RosterLockV1Config["engine"],
){
  for(const [pieceType, byTitle] of Object.entries(suggestions)){
    const definition = engine.pieceDefinitions[pieceType];
    if(!definition){
      throw new Error(`Suggested selections for ${pieceType}, which is not defined in the engine`);
    }
    const strategy = definition.selectionStrategy;
    if(strategy !== "shared" && strategy !== "personal"){
      throw new Error(`${pieceType} is ${strategy}, so nobody selects it - it can't have suggested selections`);
    }
    for(const [title, suggestion] of Object.entries(byTitle)){
      try {
        validateSuggestedSelection(suggestion, strategy);
      }catch(e){
        const message = e instanceof Error ? e.message : String(e);
        throw new Error(`Suggested selection "${title}" for ${pieceType}: ${message}`);
      }
    }
  }
}

function validateSuggestedSelection(
  { config, scriptDictionary }: SuggestedSelection,
  strategy: "shared" | "personal",
){
  validateCount(config.validation.count);
  // Ban lists name roster pieces, which an engine-level suggestion can't know.
  if(config.validation.banList && config.validation.banList.length > 0){
    throw new Error("can't have a ban list - an engine doesn't know which pieces a roster has");
  }
  if(strategy === "shared" && !config.mergeAlgorithm){
    throw new Error("shared pieces must have a merge algorithm");
  }
  for(const ref of suggestionScriptRefs(config)){
    if(!(ref.src in scriptDictionary)){
      throw new Error(`script ${ref.src} is not in the suggestion's own scriptDictionary`);
    }
    validateUntrustedScriptMethod(ref.method);
  }
}

export function suggestionScriptRefs(config: SuggestedSelection["config"]): Array<UntrustedScriptRef>{
  return [
    ...config.validation.customValidation,
    ...(config.mergeAlgorithm ? [config.mergeAlgorithm] : []),
  ];
}
