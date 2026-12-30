import { RosterLockV1Config, UntrustedScript } from "@roster-lock/types";
import type { ScriptImportGraph, ScriptImports } from "@roster-lock/shared";
import { getUntrustedScriptByFileExtension } from "./get-by-extension";
import { getScriptGlobals, parseScriptConfigs, canonicalScriptPath, resolveScriptPath } from "./globals";
import { getPluginModulesOfType } from "../plugin-management";
import { fileExtension } from "@roster-lock/utils";

// A method no script defines, so loading the script runs its top level (and
// so its static imports) and then stops with the runner's own "No <method>
// function defined in script" error instead of running anything real.
const TRACE_METHOD = "__rosterLockTraceImports__";

// What each script in the lock's scriptDictionary imports - see
// @roster-lock/shared's computeScriptUsage, which turns this into which
// scripts are used. Two passes per script:
// - Load it in its runner and record every script it pulls in while loading.
//   That's every static import (TS) and every top-level require (Lua),
//   resolved exactly the way a real run resolves them.
// - Scan its source for import()/require calls, which may sit inside
//   functions loading never runs. A literal path is resolved and added; a
//   computed one marks the script `dynamic`, since there's no telling what
//   it loads.
// Config files (json, ...) import nothing. Files no installed plugin can run
// or parse are left out, so computeScriptUsage treats them as unknown.
export async function traceScriptImports(
  pluginDir: string,
  config: RosterLockV1Config,
): Promise<ScriptImportGraph> {
  const dictionary = config.selection.scriptDictionary;
  const [untrustedScripts, untrustedConfigs] = await Promise.all([
    getPluginModulesOfType(pluginDir, "untrusted-script"),
    getPluginModulesOfType(pluginDir, "untrusted-config"),
  ]);
  // Back from canonical paths (what resolution returns) to dictionary keys.
  const keyByCanonical = new Map(Object.keys(dictionary).map((key) => [canonicalScriptPath(key), key]));
  const toKey = (path: string) => keyByCanonical.get(canonicalScriptPath(path)) ?? path;

  const graph: ScriptImportGraph = {};
  const configsByRunner = new Map<UntrustedScript<any>, Awaited<ReturnType<typeof parseScriptConfigs>>>();
  for(const [key, { content }] of Object.entries(dictionary)){
    const runner = getUntrustedScriptByFileExtension(key, untrustedScripts);
    if(!runner){
      // Config files are data - they import nothing.
      const extension = fileExtension(key);
      if(extension && untrustedConfigs.some((c) => c.extensions.includes(extension))){
        graph[key] = { imports: [], dynamic: false };
      }
      continue;
    }
    let configs = configsByRunner.get(runner);
    if(!configs){
      configs = await parseScriptConfigs(dictionary, runner, untrustedConfigs);
      configsByRunner.set(runner, configs);
    }
    graph[key] = await traceScript(config, runner, configs, key, content, toKey);
  }
  return graph;
}

async function traceScript(
  config: RosterLockV1Config,
  runner: UntrustedScript<any>,
  configs: Awaited<ReturnType<typeof parseScriptConfigs>>,
  key: string,
  content: string,
  toKey: (path: string) => string,
): Promise<ScriptImports>{
  const imports = new Set<string>();
  let error: string | undefined;

  const purpose = { type: "global-validation" as const, pieceTypes: [], users: [], input: {} };
  const globals = getScriptGlobals({
    config, randomSeeds: [], purpose, entryScript: { src: key, method: TRACE_METHOD },
  }, runner, configs);
  const requireScript = globals.requireScript;
  globals.requireScript = (target, fromPath) => {
    const found = requireScript(target, fromPath);
    // Only what this script imports directly - what those import is their
    // own entry. The entry is loaded under its canonical path. (The TS
    // runner also fetches every module with fromPath "" after resolving it -
    // those were already counted when the importer resolved them.)
    if(fromPath !== "" && canonicalScriptPath(fromPath) === canonicalScriptPath(key)){
      imports.add(toKey(found.path));
    }
    return found;
  };
  try {
    await runner.runScript(globals, purpose, content, TRACE_METHOD, canonicalScriptPath(key));
    error = "Script ran a method it was only being loaded for";
  }catch(e){
    // Runners throw Errors or plain { message } objects (the normalized
    // script error shape).
    const message = (
      typeof (e as { message?: unknown })?.message === "string" ? (e as { message: string }).message : String(e)
    );
    if(!message.includes(`No ${TRACE_METHOD} function`)) error = message;
  }

  const scanned = scanImportCalls(content);
  for(const target of scanned.literal){
    try {
      imports.add(toKey(resolveScriptPath(config.selection.scriptDictionary, runner, key, target)));
    }catch{
      // Doesn't resolve - a real run would fail there too, which isn't this
      // function's to report.
    }
  }
  imports.delete(key);

  return {
    imports: [...imports].sort(),
    dynamic: scanned.dynamic,
    ...(error !== undefined ? { error } : {}),
  };
}

// import("x") / require("x") / require "x" (Lua) - a quoted string literal
// argument is the import's path. Anything else (require(name), import(a + b))
// is dynamic. Comments and strings aren't parsed out, so a commented-out call
// counts too - which only ever makes a script look *more* used.
const CALL = /\b(?:import|require)\s*(\(\s*)?(["'`])?/g;
const LITERAL_REST = /^([^"'`\n]*)(["'`])/;
export function scanImportCalls(source: string): { literal: Array<string>, dynamic: boolean }{
  const literal: Array<string> = [];
  let dynamic = false;
  for(const match of source.matchAll(CALL)){
    const [whole, paren, quote] = match;
    const start = match.index! + whole.length;
    // `import x from "y"` / `import "y"` (no paren) are static imports - the
    // load pass already saw those. Lua's `require "x"` has no paren either.
    const isLuaBareRequire = !paren && quote && whole.startsWith("require");
    if(!paren && !isLuaBareRequire) continue;
    if(!quote){
      dynamic = true;
      continue;
    }
    const rest = LITERAL_REST.exec(source.slice(start));
    if(!rest || rest[2] !== quote || (quote === "`" && rest[1].includes("${"))){
      dynamic = true;
      continue;
    }
    // Followed by anything but the closing paren (e.g. "a" + b) is computed.
    if(paren){
      const after = source.slice(start + rest[0].length).trimStart();
      if(!after.startsWith(")") && !after.startsWith(",")){
        dynamic = true;
        continue;
      }
    }
    literal.push(rest[1]);
  }
  return { literal, dynamic };
}
