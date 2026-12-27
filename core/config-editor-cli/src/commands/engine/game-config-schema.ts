import { Command } from "commander";
import { SchemaObject } from "ajv";
import { ROSTERLOCK_V1_CASTER_JSONSCHEMA } from "@roster-lock/shared";
import { resolveDraftPath, readDraft, writeDraft } from "../../lib/draft-io";
import { withDraftOption } from "../../lib/cli-options";
import { withErrorHandling } from "../../lib/errors";
import { readJsonInput } from "../../lib/json-input";
import { gameConfigSchemaInput } from "../../lib/schemas";
import { fillGameConfig, GameConfigMismatchError } from "../../lib/game-config";

// engine.gameConfigSchema: a JSON Schema for the game's own match settings,
// normally copied from the game launcher plugin. The values live in the
// lock's top-level gameConfig, which has to exist exactly when this does -
// so setting the schema also writes gameConfig (the current values, with
// anything unset filled in from the schema's defaults), and clearing it
// removes gameConfig too. Change values with "game-config set".
export const setGameConfigSchemaCommand = withDraftOption(new Command("set-game-config-schema"))
  .description(
    "Set the JSON Schema for the game's match settings (engine.gameConfigSchema) on the staged lock; " +
    "gameConfig is filled in from its defaults"
  )
  .option("--json <file>", "the JSON Schema, read from a JSON file (or \"-\" for stdin); replaces the current one")
  .option("--clear", "remove engine.gameConfigSchema, and gameConfig with it")
  .action(withErrorHandling(async (opts: { draft?: string, json?: string, clear?: boolean }) => {
    if(opts.clear && opts.json){
      throw new Error("--clear and --json can't be used together");
    }
    if(!opts.clear && !opts.json){
      throw new Error("Pass --json <file> to set the game config schema, or --clear to remove it");
    }
    const draftPath = resolveDraftPath(opts.draft);
    const draft = readDraft(draftPath);
    const lock = draft.stagedLock;

    if(opts.clear){
      delete lock.engine.gameConfigSchema;
      delete lock.gameConfig;
    } else {
      const schema = await readJsonInput(opts.json!, gameConfigSchemaInput) as SchemaObject;
      lock.engine.gameConfigSchema = schema;
      try {
        lock.gameConfig = fillGameConfig(schema, lock.gameConfig ?? {});
      } catch(e){
        if(!(e instanceof GameConfigMismatchError)) throw e;
        throw new Error(
          `${(e as Error).message} - the current gameConfig doesn't fit the new schema; ` +
          "remove it first with \"engine set-game-config-schema --clear\""
        );
      }
    }

    ROSTERLOCK_V1_CASTER_JSONSCHEMA.cast(lock);
    writeDraft(draftPath, draft);
    console.log(opts.clear ? "Cleared engine game config schema and game config" : "Set engine game config schema");
  }));
