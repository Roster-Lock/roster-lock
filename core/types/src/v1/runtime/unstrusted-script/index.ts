import { RosterLockV1Config, UntrustedScriptRef } from "../../lock";
import { ScriptPurposeInput } from "./purpose-input";
export * from "./purpose-input";

export type ScriptStarter = {
  config: RosterLockV1Config,
  randomSeeds: string[],
  purpose: ScriptPurposeInput,
  entryScript: UntrustedScriptRef
  debugLog?: Array<string>,
};


// What requireScript found for a path: either a script in the runner's own
// language (the runner evaluates `content` itself, inside the same VM, so it
// stays under the gas limit), or a config file (json, json5, ...) that has
// already been parsed. `path` is the resolved script-dictionary key - runners
// cache modules by it and pass it back as `fromPath` for nested requires.
export type RequiredSource =
  | { type: "script", path: string, content: string }
  | { type: "config", path: string, value: unknown };

// ScriptModule is kept for UntrustedScript.exportConfig's sake.
export type ScriptGlobals<ScriptModule = unknown> = {
  randomFloat: ()=>number,
  // An integer in [min, max] - both ends included.
  randomInt: (min: number, max: number)=>number,
  shuffleIndexes: (length: number, startOffset?: number)=>Array<number>,
  getPieceMeta: (pieceType: string, pieceId: string)=>any,
  getAvailablePieces: (pieceType: string)=>Array<string>,
  // Synchronous and stateless: resolves `path` relative to `fromPath` (the
  // requiring script's own dictionary key) and returns its source. Throws when
  // nothing matches. Caching and cycle detection are the runner's job.
  requireScript: (path: string, fromPath: string)=>RequiredSource,
  log: (...args: any)=>void
};


export type ScriptRunner<ScriptModule> = (
  globals: ScriptGlobals<ScriptModule>,
  input: ScriptPurposeInput,
  script: string,
  initialMethod: string,
  // The entry script's dictionary key, so its requires resolve relative to it.
  scriptPath: string,
)=>Promise<unknown>;

export type UntrustedScript<ScriptModule> = {
  name: string,
  // Bumped whenever the same script and inputs could give a different result
  // (e.g. a change to math.random or to how values convert to JSON). Machines
  // in one room must run the same runtime version or their final selections
  // won't match. Other implementations of the same language (the Rust native
  // runner) declare the same number to say they behave identically.
  runtimeVersion: number,
  extensions: Array<string>,
  directoryFile: Array<string>,
  runScript: ScriptRunner<ScriptModule>,
  exportConfig: (config: any)=>ScriptModule
};

export type UntrustedConfig = {
  name: string,
  extensions: Array<string>,
  runConfig: (configString: string)=>Promise<unknown>
};

export type ScriptStackFrame = {
  filename: string | null,
  line: number | null,
  name: string | null,
};

export type NormalizedScriptError = {
  type: "UntrustedScriptError"
  message: string,
  filename: string | null,
  line: number | null,
  column: number | null,
  stack: ScriptStackFrame[] | null,
};
