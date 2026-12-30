import { Command } from "commander";
import { readFileSync } from "node:fs";
import { resolve, relative, basename, sep } from "node:path";
import { ROSTERLOCK_V1_CASTER_JSONSCHEMA, EMPTY_ROSTER_NORMAL_SELECTION } from "@roster-lock/shared";
import { SuggestedSelection } from "@roster-lock/types";
import { bufferToStr, cloneJSON } from "@roster-lock/utils";
import { resolveDraftPath, readDraft, writeDraft } from "../../lib/draft-io";
import { withDraftOption } from "../../lib/cli-options";
import { withErrorHandling } from "../../lib/errors";
import { readJsonInput } from "../../lib/json-input";
import { selectionOverridesSchemas } from "../../lib/schemas";
import { describeSchemaShape } from "../../lib/schema-help";

function collect(value: string, previous: Array<string>){
  return [...previous, value];
}

// engine.suggestedSelections: a ready-made "normal" selection config for a
// piece type, normally copied from the game launcher plugin. Its script refs
// point into its own scriptDictionary, built from --script files.
export const setSuggestedSelectionCommand = withDraftOption(new Command("set-suggested-selection"))
  .description(
    "Add (or replace) a suggested selection config for a piece type in engine.suggestedSelections; " +
    "roster authors apply it with \"selection apply-suggestion\""
  )
  .argument("<pieceType>", "the piece type key")
  .argument("<title>", "the suggestion's title, unique per piece type, e.g. \"1v1\"")
  .option(
    "--json <file>",
    "normal selection fields to merge onto the empty normal config, read from a JSON file (or \"-\" for stdin). " +
    `Shape: ${describeSchemaShape(selectionOverridesSchemas.normal)}`
  )
  .option("--description <text>", "a short description shown next to the title")
  .option("--script <file>", "a script the config refers to (or one those import); repeatable", collect, [])
  .option(
    "--script-root <dir>",
    "script keys are paths relative to this folder (defaults to each script's own basename)"
  )
  .action(withErrorHandling(async (pieceType: string, title: string, opts: {
    draft?: string, json?: string, description?: string, script: Array<string>, scriptRoot?: string,
  }) => {
    const draftPath = resolveDraftPath(opts.draft);
    const draft = readDraft(draftPath);
    const engine = draft.stagedLock.engine;

    const overrides = opts.json ? await readJsonInput(opts.json, selectionOverridesSchemas.normal) : {};
    const scriptDictionary: SuggestedSelection["scriptDictionary"] = {};
    for(const file of opts.script){
      const absolutePath = resolve(process.cwd(), file);
      const key = opts.scriptRoot
        ? relative(resolve(process.cwd(), opts.scriptRoot), absolutePath).split(sep).join("/")
        : basename(absolutePath);
      if(key.startsWith("../")) throw new Error(`${file} is outside --script-root`);
      scriptDictionary[key] = { content: bufferToStr(readFileSync(absolutePath)) };
    }

    const suggestion: SuggestedSelection = {
      ...(opts.description ? { description: opts.description } : {}),
      config: { ...cloneJSON(EMPTY_ROSTER_NORMAL_SELECTION), ...overrides, type: "normal" },
      scriptDictionary,
    };
    // EMPTY_ROSTER_NORMAL_SELECTION carries mergeAlgorithm: undefined.
    if(!suggestion.config.mergeAlgorithm) delete suggestion.config.mergeAlgorithm;

    const suggestions = engine.suggestedSelections ??= {};
    (suggestions[pieceType] ??= {})[title] = suggestion;

    ROSTERLOCK_V1_CASTER_JSONSCHEMA.cast(draft.stagedLock);
    writeDraft(draftPath, draft);
    console.log(`Set suggested selection "${title}" for ${pieceType}`);
  }));

export const removeSuggestedSelectionCommand = withDraftOption(new Command("remove-suggested-selection"))
  .description("Remove a suggested selection config from engine.suggestedSelections")
  .argument("<pieceType>", "the piece type key")
  .argument("<title>", "the suggestion's title")
  .action(withErrorHandling(async (pieceType: string, title: string, opts: { draft?: string }) => {
    const draftPath = resolveDraftPath(opts.draft);
    const draft = readDraft(draftPath);
    const engine = draft.stagedLock.engine;
    const byTitle = engine.suggestedSelections?.[pieceType];
    if(!byTitle || !(title in byTitle)){
      throw new Error(`No suggested selection "${title}" for ${pieceType}`);
    }
    delete byTitle[title];
    if(Object.keys(byTitle).length === 0) delete engine.suggestedSelections![pieceType];
    if(Object.keys(engine.suggestedSelections!).length === 0) delete engine.suggestedSelections;

    ROSTERLOCK_V1_CASTER_JSONSCHEMA.cast(draft.stagedLock);
    writeDraft(draftPath, draft);
    console.log(`Removed suggested selection "${title}" for ${pieceType}`);
  }));
