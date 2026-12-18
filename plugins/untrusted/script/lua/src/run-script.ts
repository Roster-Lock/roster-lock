import { UntrustedScript } from "@roster-lock/types";
import { LuaEngine, LuaFactory } from "wasmoon";
import { getOrCreate } from "./util";
import { parseLuaError } from "./error";
import { RUNNER_LUA } from "./runner-lua/index.generated";

// The Lua side - sandbox, gas limit, ordered pairs/next, math.random,
// require and the JSON codec - is native/shared/lua/runner/*.lua, the same
// chunk every Roster Lock host runs in the same Lua build (wasmoon's
// glue.wasm). This file only passes strings and numbers across.

const getFactory = getOrCreate(() => new LuaFactory());

function errorMessage(e: unknown){
  return e instanceof Error ? e.message : String(e);
}

// A fresh Lua state per run, created with the clock reading 0: Lua seeds its
// string hashing from the time, and every host starts from the same seed.
// The state is created synchronously, so only this call sees the frozen clock.
async function newEngine(){
  const luaModule = await getFactory().getLuaModule();
  const realNow = Date.now;
  Date.now = () => 0;
  try {
    return new LuaEngine(luaModule, { openStandardLibs: true, injectObjects: false });
  } finally {
    Date.now = realNow;
  }
}

export const runLuaScript: UntrustedScript<any>["runScript"] = async function(
  globals, input, script, initialMethod, scriptPath
) {
  const lua = await newEngine();
  try {
    lua.global.set("__rl_script", script);
    lua.global.set("__rl_method", initialMethod);
    lua.global.set("__rl_entry_path", scriptPath);
    lua.global.set("__rl_input", JSON.stringify(input));
    lua.global.set("__rl_random_float", () => globals.randomFloat());
    lua.global.set("__rl_random_int", (min: number, max: number) => globals.randomInt(min, max));
    lua.global.set("__rl_shuffle_indexes", (length: number, start: number) => (
      JSON.stringify(globals.shuffleIndexes(length, start))
    ));
    lua.global.set("__rl_piece_meta", (pieceType: string, pieceId: string) => (
      JSON.stringify(globals.getPieceMeta(pieceType, pieceId) ?? {})
    ));
    lua.global.set("__rl_available_pieces", (pieceType: string) => (
      JSON.stringify(globals.getAvailablePieces(pieceType))
    ));
    lua.global.set("__rl_require_source", (path: string, fromPath: string) => {
      try {
        return JSON.stringify({ ok: true, source: globals.requireScript(path, fromPath) });
      }catch(e){
        return JSON.stringify({ ok: false, error: errorMessage(e) });
      }
    });
    lua.global.set("__rl_log", (message: string) => globals.log(message));

    const outcome = JSON.parse(await lua.doString(RUNNER_LUA)) as
      | { ok: true, value: unknown }
      | { ok: false, error: string };
    if(outcome.ok) return outcome.value;
    if(outcome.error === "Script gas limit exceeded") throw new Error(outcome.error);
    throw parseLuaError(outcome.error);
  } finally {
    lua.global.close();
  }
};
