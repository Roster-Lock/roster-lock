import {
  RosterLockV1Config, ScriptDictionary, SuggestedSelection, UntrustedScriptRef,
} from "@roster-lock/types";
import { canonicalJSONStringify, cloneJSON } from "@roster-lock/utils";

export class ScriptDictionaryConflictError extends Error {
  constructor(public readonly paths: Array<string>){
    super(
      "These scripts already exist with different content: " + paths.join(", ")
    );
    this.name = "ScriptDictionaryConflictError";
  }
}

// Paths that are in both dictionaries with different content. Same path and
// same content isn't a conflict - two suggestions sharing a helper, or
// applying the same one twice, merge cleanly.
export function findScriptConflicts(
  target: ScriptDictionary, incoming: ScriptDictionary,
): Array<string>{
  return Object.entries(incoming)
    .filter(([path, { content }]) => path in target && target[path].content !== content)
    .map(([path]) => path);
}

// Throws ScriptDictionaryConflictError (without changing anything) on conflict.
export function mergeScriptDictionaries(
  target: ScriptDictionary, incoming: ScriptDictionary,
): ScriptDictionary {
  const conflicts = findScriptConflicts(target, incoming);
  if(conflicts.length > 0) throw new ScriptDictionaryConflictError(conflicts);
  return { ...target, ...cloneJSON(incoming) };
}

export function getSuggestedSelection(
  lock: RosterLockV1Config, pieceType: string, title: string,
): SuggestedSelection {
  const suggestion = lock.engine.suggestedSelections?.[pieceType]?.[title];
  if(!suggestion){
    throw new Error(`The engine has no suggested selection "${title}" for ${pieceType}`);
  }
  return suggestion;
}

// Copies the suggestion's config into selection.piece[pieceType] (replacing
// whatever was there) and merges its scripts into selection.scriptDictionary.
// Nothing is removed: scripts the old config used may still be used by
// something else - see computeScriptUsage for working out which aren't.
// Returns a new lock; throws ScriptDictionaryConflictError on conflict.
export function applySuggestedSelection(
  lock: RosterLockV1Config, pieceType: string, title: string,
): RosterLockV1Config {
  const suggestion = getSuggestedSelection(lock, pieceType, title);
  return {
    ...lock,
    selection: {
      ...lock.selection,
      piece: { ...lock.selection.piece, [pieceType]: cloneJSON(suggestion.config) },
      scriptDictionary: mergeScriptDictionaries(
        lock.selection.scriptDictionary, suggestion.scriptDictionary,
      ),
    },
  };
}

// The title of the suggestion the piece type's current selection config is
// an exact copy of - same config, and every script the suggestion brings is
// in the lock with the same content - or undefined. Nothing in the lock
// records where a config came from, so this is worked out by comparing.
export function findMatchingSuggestion(
  lock: RosterLockV1Config, pieceType: string,
): string | undefined {
  const current = lock.selection.piece[pieceType];
  if(!current || current.type !== "normal") return undefined;
  const currentJSON = normalizedJSON(current);
  const suggestions = lock.engine.suggestedSelections?.[pieceType] ?? {};
  for(const [title, suggestion] of Object.entries(suggestions)){
    if(normalizedJSON(suggestion.config) !== currentJSON) continue;
    const scriptsMatch = Object.entries(suggestion.scriptDictionary).every(([path, { content }]) => (
      lock.selection.scriptDictionary[path]?.content === content
    ));
    if(scriptsMatch) return title;
  }
  return undefined;
}

// Drops undefined-valued keys ({ mergeAlgorithm: undefined } vs no key at all)
// before comparing.
function normalizedJSON(value: unknown){
  return canonicalJSONStringify(JSON.parse(JSON.stringify(value)));
}

// Where in the selection config a script ref sits.
export type ScriptConfigRef =
  | { type: "global-validation", index: number }
  | { type: "piece-validation", pieceType: string, index: number }
  | { type: "piece-merge", pieceType: string };

// Every script ref in the lock's selection config - the roots everything else
// is imported from.
export function selectionScriptRefs(
  selection: RosterLockV1Config["selection"],
): Array<{ ref: UntrustedScriptRef, at: ScriptConfigRef }>{
  const refs: Array<{ ref: UntrustedScriptRef, at: ScriptConfigRef }> = (selection.globalValidation ?? [])
    .map((ref, index) => ({ ref, at: { type: "global-validation", index } }));
  for(const [pieceType, config] of Object.entries(selection.piece)){
    if(config.type !== "normal") continue;
    config.validation.customValidation.forEach((ref, index) => {
      refs.push({ ref, at: { type: "piece-validation", pieceType, index } });
    });
    if(config.mergeAlgorithm) refs.push({ ref: config.mergeAlgorithm, at: { type: "piece-merge", pieceType } });
  }
  return refs;
}

// What a script imports, as found by actually loading it (see
// plugin-runtime's traceScriptImports). `dynamic` means it may import
// something that couldn't be worked out - an import whose path is computed at
// runtime, or one inside code that loading didn't run - and `error` means it
// couldn't be loaded at all. Either way, what it imports isn't fully known.
export type ScriptImports = {
  imports: Array<string>,
  dynamic: boolean,
  error?: string,
};
export type ScriptImportGraph = Record<string, ScriptImports>;

export type ScriptUsage = {
  // "used": referenced by the selection config, or imported (transitively) by
  // something that is.
  // "unused": nothing reaches it, and everything that is used was fully
  // traced.
  // "unknown": nothing known reaches it, but something used may import
  // things that couldn't be traced (or there's no import graph at all) - so
  // it can't safely be called unused.
  status: "used" | "unused" | "unknown",
  // How a used script is reached: straight from the selection config, only
  // through another used script's imports, or both.
  via?: "config" | "import" | "both",
  // Where the selection config refers to it.
  referencedBy: Array<ScriptConfigRef>,
  // Every script that imports it (used or not). Empty without an import graph.
  importedBy: Array<string>,
};

export function computeScriptUsage(
  selection: RosterLockV1Config["selection"],
  graph?: ScriptImportGraph,
): Record<string, ScriptUsage>{
  const usage: Record<string, ScriptUsage> = {};
  for(const path of Object.keys(selection.scriptDictionary)){
    usage[path] = { status: "unknown", referencedBy: [], importedBy: [] };
  }
  const refs = selectionScriptRefs(selection);
  for(const { ref, at } of refs) usage[ref.src]?.referencedBy.push(at);
  for(const [importer, { imports }] of Object.entries(graph ?? {})){
    for(const path of imports) usage[path]?.importedBy.push(importer);
  }

  const used = new Set<string>();
  const importedByUsed = new Set<string>();
  let fullyTraced = !!graph;
  const queue = refs.map(({ ref }) => ref.src);
  while(queue.length > 0){
    const path = queue.pop()!;
    if(used.has(path)) continue;
    used.add(path);
    if(!graph) continue;
    const traced = graph[path];
    if(!traced){
      // Referenced but never traced (e.g. a script type no plugin runs).
      if(path in selection.scriptDictionary) fullyTraced = false;
      continue;
    }
    if(traced.dynamic || traced.error) fullyTraced = false;
    for(const imported of traced.imports){
      importedByUsed.add(imported);
      queue.push(imported);
    }
  }

  for(const [path, entry] of Object.entries(usage)){
    entry.importedBy.sort();
    if(!used.has(path)){
      entry.status = fullyTraced ? "unused" : "unknown";
      continue;
    }
    entry.status = "used";
    const byConfig = entry.referencedBy.length > 0;
    const byImport = importedByUsed.has(path);
    entry.via = byConfig && byImport ? "both" : byConfig ? "config" : "import";
  }
  return usage;
}
// Turns a piece type's current selection config into a suggestion: the
// config plus every script it refers to and everything those import (per the
// import graph). `complete` is false when that list may be missing something -
// no graph, or a script whose imports couldn't all be traced. The ban list is
// dropped, since a suggestion can't name roster pieces.
export function suggestionFromSelection(
  lock: RosterLockV1Config, pieceType: string, graph?: ScriptImportGraph, description?: string,
): { suggestion: SuggestedSelection, complete: boolean, droppedBanList: boolean }{
  const current = lock.selection.piece[pieceType];
  if(!current || current.type !== "normal"){
    throw new Error(`${pieceType} doesn't have a normal selection config - only those can be suggested`);
  }
  const config = cloneJSON(JSON.parse(JSON.stringify(current))) as SuggestedSelection["config"];
  const droppedBanList = (config.validation.banList ?? []).length > 0;
  config.validation.banList = [];

  const dictionary = lock.selection.scriptDictionary;
  const scriptDictionary: ScriptDictionary = {};
  let complete = !!graph;
  const queue = [
    ...config.validation.customValidation.map((ref) => ref.src),
    ...(config.mergeAlgorithm ? [config.mergeAlgorithm.src] : []),
  ];
  while(queue.length > 0){
    const path = queue.pop()!;
    if(path in scriptDictionary) continue;
    const script = dictionary[path];
    if(!script) throw new Error(`${path} is referenced but isn't in the script dictionary`);
    scriptDictionary[path] = { content: script.content };
    if(!graph) continue;
    const traced = graph[path];
    if(!traced || traced.dynamic || traced.error){
      complete = false;
      if(!traced) continue;
    }
    queue.push(...traced.imports);
  }
  return {
    suggestion: { ...(description ? { description } : {}), config, scriptDictionary },
    complete,
    droppedBanList,
  };
}

// Returns a new lock with the suggestion set (added or replaced) under
// engine.suggestedSelections[pieceType][title].
export function setSuggestedSelection(
  lock: RosterLockV1Config, pieceType: string, title: string, suggestion: SuggestedSelection,
): RosterLockV1Config {
  const suggestions = lock.engine.suggestedSelections ?? {};
  return {
    ...lock,
    engine: {
      ...lock.engine,
      suggestedSelections: {
        ...suggestions,
        [pieceType]: { ...(suggestions[pieceType] ?? {}), [title]: suggestion },
      },
    },
  };
}

// Returns a new lock without that suggestion. Empty piece types, and an empty suggestedSelections, are dropped.
export function removeSuggestedSelection(
  lock: RosterLockV1Config, pieceType: string, title: string,
): RosterLockV1Config {
  const suggestions = { ...(lock.engine.suggestedSelections ?? {}) };
  const { [title]: _removed, ...rest } = suggestions[pieceType] ?? {};
  if(Object.keys(rest).length > 0) suggestions[pieceType] = rest;
  else delete suggestions[pieceType];
  const engine = { ...lock.engine };
  delete engine.suggestedSelections;
  if(Object.keys(suggestions).length === 0) return { ...lock, engine };
  return { ...lock, engine: { ...engine, suggestedSelections: suggestions } };
}

// Returns a new lock without the given scripts.
export function removeScripts(
  lock: RosterLockV1Config, paths: Iterable<string>,
): RosterLockV1Config {
  const scriptDictionary = { ...lock.selection.scriptDictionary };
  for(const path of paths) delete scriptDictionary[path];
  return { ...lock, selection: { ...lock.selection, scriptDictionary } };
}
