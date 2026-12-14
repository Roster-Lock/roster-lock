
import { UntrustedScript } from "@roster-lock/types";
import { DefaultIntrinsics, newQuickJSAsyncWASMModule, QuickJSContext } from "quickjs-emscripten";
import { extractQuickJSError } from "./error";
import { transpileModule, ModuleKind, ScriptTarget } from "typescript";

import { getOrCreate } from "./util";

const getQuickJSPromise = getOrCreate(()=>(newQuickJSAsyncWASMModule()));

const MAX_CYCLES = 5_000_000 / 1024;
function transpile(source: string){
  return transpileModule(source, {
    compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ESNext }
  }).outputText;
}

function failure(e: unknown){
  return { error: e instanceof Error ? e : new Error(String(e)) };
}

export const runTSScript: UntrustedScript<string>["runScript"] = async function(
  globals, input, scriptRaw, initialMethod, scriptPath
){
  const QuickJS = await getQuickJSPromise();
  // No Date: QuickJS reads the host clock and local time zone, so a script
  // using it could disagree between machines. It fails loudly instead.
  const vm = QuickJS.newContext({ intrinsics: { ...DefaultIntrinsics, Date: false } });

  try {

    let interruptCycles = 0;
    vm.runtime.setInterruptHandler(() => ++interruptCycles > MAX_CYCLES);
    // Module names are script-dictionary keys. The normalizer resolves an
    // import relative to the importing module (the entry script's name is
    // its scriptPath, set by evalCodeAsync below); the loader fetches the
    // resolved key, which a leading "/" anchors at the dictionary root.
    // QuickJS caches modules and handles import cycles itself, and its
    // interrupt handler covers imported code too.
    // A failure returned from the normalizer loses its message in this
    // binding (QuickJS goes on to ask the loader for an empty name), so a
    // failed resolution is stashed under a placeholder name that the loader
    // turns back into the original error.
    const resolveErrors = new Map<string, unknown>();
    vm.runtime.setModuleLoader(
      (moduleName)=>{
        if(resolveErrors.has(moduleName)) return failure(resolveErrors.get(moduleName));
        try {
          const found = globals.requireScript("/" + moduleName, "");
          if(found.type === "script") return transpile(found.content);
          return `export default (${JSON.stringify(found.value)});`;
        }catch(e){
          return failure(e);
        }
      },
      (baseModuleName, requestedName)=>{
        try {
          return globals.requireScript(requestedName, baseModuleName).path;
        }catch(e){
          // Plain text: QuickJS passes names through C strings, so a NUL
          // would cut it short. Only a dictionary key spelled exactly like
          // this could collide, which no real lock does.
          const placeholder = `roster-lock:unresolved-import:${resolveErrors.size}`;
          resolveErrors.set(placeholder, e);
          return placeholder;
        }
      },
    );

    // Debug
    vm.setProp(vm.global, "log", vm.newFunction("log", (...handles) => {
      globals.log(...handles.map(h => vm.dump(h)));
    }));

    // RNG
    vm.setProp(vm.global, "randomFloat", vm.newFunction("randomFloat", ()=>{
      return vm.newNumber(globals.randomFloat());
    }));
    vm.setProp(vm.global, "randomInt", vm.newFunction("randomInt", (minHandle, maxHandle)=>{
      const min = vm.getNumber(minHandle);
      const max = vm.getNumber(maxHandle);
      return vm.newNumber(globals.randomInt(min, max));
    }));
    vm.setProp(vm.global, "shuffleIndexes", vm.newFunction("shuffleIndexes", (lengthHandle)=>{
      const length = vm.getNumber(lengthHandle);
      const indexes = globals.shuffleIndexes(length);
      return newJSON(vm, indexes);
    }));
    // Overriding the Math.random just in case people try to use it
    vm.evalCode("Math.random = randomFloat;");

    vm.setProp(vm.global, "getPieceMeta", vm.newFunction("getPieceMeta", (pieceTypeHandle, pieceIdHandle) =>{
      const pieceType = vm.getString(pieceTypeHandle);
      const pieceId = vm.getString(pieceIdHandle);
      const meta = globals.getPieceMeta(pieceType, pieceId);
      return newJSON(vm, meta);
    }));
    vm.setProp(vm.global, "getAvailablePieces", vm.newFunction("getAvailablePieces", (pieceTypeHandle) =>{
      const pieceType = vm.getString(pieceTypeHandle);
      const pieces = globals.getAvailablePieces(pieceType);
      return newJSON(vm, pieces);
    }));

    // Add Input
    vm.setProp(vm.global, "scriptPurpose", vm.newString(input.type));
    if(input.type === "piece-user-validation"){
      vm.setProp(vm.global, "pieceType", vm.newString(input.pieceType));
      vm.setProp(vm.global, "selection", newJSON(vm, input.input));
    } else if(input.type === "piece-merge"){
      vm.setProp(vm.global, "pieceType", vm.newString(input.pieceType));
      vm.setProp(vm.global, "users", newJSON(vm, input.users));
      vm.setProp(vm.global, "selection", newJSON(vm, input.input));
    } else if(input.type === "global-validation"){
      vm.setProp(vm.global, "pieceTypes", newJSON(vm, input.pieceTypes));
      vm.setProp(vm.global, "users", newJSON(vm, input.users));
      vm.setProp(vm.global, "selection", newJSON(vm, input.input));
    } else {
      throw new Error("Unknown Input Type");
    }

    const { outputText } = transpileModule(scriptRaw, {
      compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ESNext }
    });
    const throwIfInterrupted = () => {
      if (interruptCycles > MAX_CYCLES) throw new Error("Script cycle limit exceeded");
    };

    const loadResult = await vm.evalCodeAsync(outputText, scriptPath);
    if ("error" in loadResult) {
      throwIfInterrupted();
      throw extractQuickJSError(vm, loadResult.error!);
    }
    loadResult.value!.dispose();

    const main = vm.getProp(vm.global, initialMethod);
    if(vm.typeof(main) !== "function"){
      throw new Error(`No ${initialMethod} function defined in script`);
    }

    const evalResult = await vm.evalCodeAsync(`Promise.resolve().then(()=>(${initialMethod}()));`);
    if ("error" in evalResult) {
      throwIfInterrupted();
      throw extractQuickJSError(vm, evalResult.error!);
    }
    const resultPromise = vm.resolvePromise(evalResult.value!);
    vm.runtime.executePendingJobs();
    const awaitedResult = await resultPromise;
    if ("error" in awaitedResult) {
      throwIfInterrupted();
      throw extractQuickJSError(vm, awaitedResult.error!);
    }
    return vm.dump(awaitedResult.value!);
  }finally{
    vm.dispose();
  }
};

function newJSON(vm: QuickJSContext, value: any){
  // Wrap in parens: a leading `{` in an eval'd program is parsed as a
  // block statement, not an object literal, which breaks on any object value.
  return vm.unwrapResult(vm.evalCode(`(${JSON.stringify(value)})`));
}

