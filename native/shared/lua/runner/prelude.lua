-- Roster Lock Lua script runner, runtime version 2.
--
-- Every host (the TypeScript plugin, native/rust, ...) runs prelude.lua,
-- keys.lua, json.lua and sandbox.lua joined, in order, as one Lua 5.4 chunk, so
-- each implementation is predictable: every machine running it gets the same
-- results and gas use. The host only passes strings and numbers across.
--
-- Before running this chunk the host sets these globals (all removed again
-- before the script sees anything):
--   __rl_script          the entry script's source
--   __rl_method          the entry function's name (usually "main")
--   __rl_entry_path      the entry script's dictionary key, for require()
--   __rl_input           the ScriptPurposeInput as JSON
--   __rl_random_float()                 -> number in [0, 1)
--   __rl_random_int(min, max)           -> integer in [min, max)
--   __rl_shuffle_indexes(length, start) -> JSON array
--   __rl_piece_meta(pieceType, pieceId) -> JSON object
--   __rl_available_pieces(pieceType)    -> JSON array
--   __rl_require_source(path, fromPath) -> JSON {"ok":true,"source":{path,type,content|value}}
--                                          or {"ok":false,"error":"..."}
--   __rl_log(message)
-- The chunk returns a JSON string: {"ok":true,"value":...} or
-- {"ok":false,"error":"..."}.
--
-- Gas: only the script's own work counts - its code, required modules, and
-- the ordered pairs/next it calls (minus their sorting). Decoding inputs and
-- host results, encoding the return value, and sorting keys don't, so the
-- count can't depend on how a host formats JSON or on Lua's hash layout.

local MAX_GAS = 5000000

local host = {
  script = __rl_script, method = __rl_method, entryPath = __rl_entry_path, input = __rl_input,
  randomFloat = __rl_random_float, randomInt = __rl_random_int, shuffleIndexes = __rl_shuffle_indexes,
  pieceMeta = __rl_piece_meta, availablePieces = __rl_available_pieces,
  requireSource = __rl_require_source, log = __rl_log,
}
__rl_script, __rl_method, __rl_entry_path, __rl_input = nil, nil, nil, nil
__rl_random_float, __rl_random_int, __rl_shuffle_indexes = nil, nil, nil
__rl_piece_meta, __rl_available_pieces, __rl_require_source, __rl_log = nil, nil, nil, nil

local rawNext, rawget, rawequal, type, error, pcall, select = next, rawget, rawequal, type, error, pcall, select
local tostring_, tointeger, mathType, utf8char = tostring, math.tointeger, math.type, utf8.char
local concat, sort, tpack, tunpack = table.concat, table.sort, table.pack, table.unpack
local sfind, ssub, smatch, sgsub, sbyte, sformat = string.find, string.sub, string.match, string.gsub, string.byte, string.format
local utf8len, tonumber_, ipairs_ = utf8.len, tonumber, ipairs
-- Everything the runner itself calls is captured here, before the script
-- runs: a script can replace globals (string.find, ipairs, ...), and the
-- runner's uncounted work must never call script code.
local sethook, getinfo = debug.sethook, debug.getinfo
-- This chunk's own source name, so the gas hook can tell runner code from script code.
local runnerSource = getinfo(1, "S").source

---------------------------------------------------------------- gas

-- Once the limit is passed, every instruction of script code fails - so a
-- script can't catch the error with pcall and carry on - while the runner's
-- own few instructions (unwinding require, removing the hook) still run.
local gas = 0
local function gasHook()
  gas = gas + 1
  if gas > MAX_GAS and getinfo(2, "S").source ~= runnerSource then error("Gas limit exceeded") end
end
local gasRunning = false
local function startGas() gasRunning = true sethook(gasHook, "", 1) end
local function stopGas() gasRunning = false sethook() end

-- Runs f without counting it toward gas (when gas is being counted at all):
-- work that isn't the script's own, or whose cost would otherwise depend on
-- something the script can't see.
local function uncounted(f, ...)
  if not gasRunning then return f(...) end
  stopGas()
  local results = tpack(pcall(f, ...))
  startGas()
  if not results[1] then error(results[2], 0) end
  return tunpack(results, 2, results.n)
end
