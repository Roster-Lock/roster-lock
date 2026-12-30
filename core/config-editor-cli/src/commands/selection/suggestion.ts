import { Command } from "commander";
import {
  ROSTERLOCK_V1_CASTER_JSONSCHEMA, applySuggestedSelection, computeScriptUsage, removeScripts,
  ScriptDictionaryConflictError, ScriptConfigRef,
} from "@roster-lock/shared";
import { RosterLockV1Draft } from "@roster-lock/types";
import { traceScriptImports, DEFAULT_PLUGIN_DIR } from "@roster-lock/plugin-runtime";
import { resolveDraftPath, readDraft, writeDraft } from "../../lib/draft-io";
import { withDraftOption } from "../../lib/cli-options";
import { withErrorHandling } from "../../lib/errors";

function describeConfigRef(at: ScriptConfigRef): string {
  if(at.type === "global-validation") return `globalValidation[${at.index}]`;
  if(at.type === "piece-validation") return `${at.pieceType} validation[${at.index}]`;
  return `${at.pieceType} merge algorithm`;
}

async function usageOf(lock: RosterLockV1Draft["stagedLock"]){
  return computeScriptUsage(lock.selection, await traceScriptImports(DEFAULT_PLUGIN_DIR, lock));
}

function dropScripts(draft: RosterLockV1Draft, paths: Array<string>){
  draft.stagedLock = removeScripts(draft.stagedLock, paths);
  for(const path of paths) delete draft.draft.selectionScriptInfo[path];
}

export const applySuggestionCommand = withDraftOption(new Command("apply-suggestion"))
  .description(
    "Replace a piece type's selection config with one of engine.suggestedSelections, merging its scripts in " +
    "(fails if a script already exists with different content)"
  )
  .argument("<pieceType>", "the piece type key")
  .argument("<title>", "the suggestion's title")
  .option(
    "--remove-unused",
    "afterwards, remove scripts the old config used that nothing uses anymore (traced with the installed script plugins)"
  )
  .action(withErrorHandling(async (pieceType: string, title: string, opts: { draft?: string, removeUnused?: boolean }) => {
    const draftPath = resolveDraftPath(opts.draft);
    const draft = readDraft(draftPath);
    const before = draft.stagedLock;

    try {
      draft.stagedLock = applySuggestedSelection(before, pieceType, title);
    }catch(e){
      if(!(e instanceof ScriptDictionaryConflictError)) throw e;
      throw new Error(`${e.message} - rename or remove those scripts first`);
    }

    let removed: Array<string> = [];
    if(opts.removeUnused){
      const [usageBefore, usageAfter] = await Promise.all([usageOf(before), usageOf(draft.stagedLock)]);
      removed = Object.keys(usageAfter).filter((path) => (
        usageAfter[path].status === "unused" && usageBefore[path]?.status === "used"
      ));
      dropScripts(draft, removed);
    }

    ROSTERLOCK_V1_CASTER_JSONSCHEMA.cast(draft.stagedLock);
    writeDraft(draftPath, draft);
    console.log(`Applied suggested selection "${title}" to ${pieceType}`);
    if(removed.length > 0) console.log(`Removed unused script(s): ${removed.join(", ")}`);
  }));

export const scriptUsageCommand = withDraftOption(new Command("script-usage"))
  .description(
    "List which scripts the staged lock's selection config uses (directly or through imports), " +
    "traced with the installed script plugins"
  )
  .option("--remove-unused", "remove every script reported as unused")
  .action(withErrorHandling(async (opts: { draft?: string, removeUnused?: boolean }) => {
    const draftPath = resolveDraftPath(opts.draft);
    const draft = readDraft(draftPath);
    const usage = await usageOf(draft.stagedLock);
    for(const path of Object.keys(usage).sort()){
      const { status, via, referencedBy, importedBy } = usage[path];
      const users = [
        ...referencedBy.map(describeConfigRef),
        ...importedBy.map((importer) => `imported by ${importer}`),
      ];
      const label = status === "used" ? `used (${via})` : status;
      console.log(`${label.padEnd(13)} ${path}${users.length > 0 ? ` - ${users.join(", ")}` : ""}`);
    }
    if(opts.removeUnused){
      const unused = Object.keys(usage).filter((path) => usage[path].status === "unused");
      dropScripts(draft, unused);
      ROSTERLOCK_V1_CASTER_JSONSCHEMA.cast(draft.stagedLock);
      writeDraft(draftPath, draft);
      console.log(unused.length > 0 ? `Removed ${unused.length} unused script(s)` : "No unused scripts");
    }
  }));
