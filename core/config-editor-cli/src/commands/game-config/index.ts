import { Command } from "commander";
import { ROSTERLOCK_V1_CASTER_JSONSCHEMA } from "@roster-lock/shared";
import { GameConfigJSONObject } from "@roster-lock/types";
import { resolveDraftPath, readDraft, writeDraft } from "../../lib/draft-io";
import { withDraftOption } from "../../lib/cli-options";
import { withErrorHandling } from "../../lib/errors";
import { readJsonInput } from "../../lib/json-input";
import { gameConfigValuesInput } from "../../lib/schemas";
import { fillGameConfig } from "../../lib/game-config";

function collect(value: string, previous: Array<string>){
  return [...previous, value];
}

// "rounds=1" -> ["rounds", 1]; a value that isn't JSON is taken as a string,
// so "teamMode=tag" works without quoting.
function parseAssignment(assignment: string): [string, unknown] {
  const eq = assignment.indexOf("=");
  if(eq <= 0) throw new Error(`--set expects <property>=<value>, got "${assignment}"`);
  const raw = assignment.slice(eq + 1);
  let value: unknown;
  try { value = JSON.parse(raw); } catch { value = raw; }
  return [assignment.slice(0, eq), value];
}

// The lock's gameConfig: the roster author's match settings. Checked against
// engine.gameConfigSchema here, with anything the schema has a `default` for
// and the lock doesn't set filled in. There's no --clear: gameConfig exists
// exactly when engine.gameConfigSchema does, so it goes away with
// "engine set-game-config-schema --clear".
export const gameConfigSetCommand = withDraftOption(new Command("set"))
  .description("Set the staged lock's game config (match settings), checked against engine.gameConfigSchema")
  .option("--json <file>", "the settings, read from a JSON file (or \"-\" for stdin); replaces the current ones")
  .option(
    "--set <property=value>",
    "set one setting (value parsed as JSON, else taken as a string); repeatable, applied after --json",
    collect, [] as Array<string>,
  )
  .action(withErrorHandling(async (opts: { draft?: string, json?: string, set: Array<string> }) => {
    const draftPath = resolveDraftPath(opts.draft);
    const draft = readDraft(draftPath);
    const lock = draft.stagedLock;

    const schema = lock.engine.gameConfigSchema;
    if(schema === undefined){
      throw new Error("The staged lock has no engine.gameConfigSchema - set one with \"engine set-game-config-schema\" first");
    }
    // Already JSON.parse'd, so the zod-unknown values are plain JSON.
    const values: GameConfigJSONObject = structuredClone(
      opts.json
        ? await readJsonInput(opts.json, gameConfigValuesInput) as GameConfigJSONObject
        : lock.gameConfig ?? {}
    );
    for(const [property, value] of opts.set.map(parseAssignment)){
      values[property] = value as GameConfigJSONObject[string];
    }
    lock.gameConfig = fillGameConfig(schema, values);

    ROSTERLOCK_V1_CASTER_JSONSCHEMA.cast(lock);
    writeDraft(draftPath, draft);
    console.log("Set game config");
  }));

export const gameConfigShowCommand = withDraftOption(new Command("show"))
  .description("Print the staged lock's game config")
  .action(withErrorHandling(async (opts: { draft?: string }) => {
    const draft = readDraft(resolveDraftPath(opts.draft));
    console.log(JSON.stringify(draft.stagedLock.gameConfig ?? null, null, 2));
  }));
