-- Roster Lock Lua script runner, runtime version 2.
--
-- Every host (the TypeScript plugin, native/rust, ...) runs this one chunk
-- in Lua 5.4, so each implementation is predictable: every machine running
-- it gets the same results and gas use. The host only passes strings and
-- numbers across; all conversion and sandboxing happen here.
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

---------------------------------------------------------------- key order

-- The order pairs/next visit keys in: numbers ascending, then strings by
-- byte, then false before true. Lua itself promises no order, and its real
-- order depends on a per-state hash seed - so two machines could otherwise
-- walk the same table differently and disagree on a result.
local typeRank = { number = 1, string = 2, boolean = 3 }
local function keyBefore(a, b)
  local rankA, rankB = typeRank[type(a)], typeRank[type(b)]
  if not rankA or not rankB then
    error("can't iterate a table with " .. type(rankA and b or a) .. " keys in a predictable order", 0)
  end
  if rankA ~= rankB then return rankA < rankB end
  if rankA == 3 then return (not a) and b end
  return a < b
end

local function sortedKeys(t)
  local keys, k = {}, rawNext(t)
  while k ~= nil do
    keys[#keys + 1] = k
    k = rawNext(t, k)
  end
  -- How many comparisons a sort makes depends on the order the keys start
  -- in, which comes from Lua's hash layout - so it isn't counted, or gas use
  -- could differ between runs of the same script.
  uncounted(sort, keys, keyBefore)
  return keys
end

---------------------------------------------------------------- JSON codec

-- Tables decoded from JSON remember whether they were an array or an object,
-- so an input passed straight back comes out the same - empty ones included.
local arrayTag = setmetatable({}, { __mode = "k" })
local objectTag = setmetatable({}, { __mode = "k" })

local escapes = { ['"'] = '"', ['\\'] = '\\', ['/'] = '/', b = '\b', f = '\f', n = '\n', r = '\r', t = '\t' }

local function decode(text)
  local pos = 1
  local function fail(message) error("invalid JSON at " .. pos .. ": " .. message, 0) end
  local function skip() pos = sfind(text, "[^ \t\r\n]", pos) or (#text + 1) end
  local value

  local function str()
    pos = pos + 1
    local parts = {}
    while true do
      local at = sfind(text, '["\\]', pos)
      if not at then fail("unterminated string") end
      parts[#parts + 1] = ssub(text, pos, at - 1)
      if ssub(text, at, at) == '"' then
        pos = at + 1
        return concat(parts)
      end
      local escape = ssub(text, at + 1, at + 1)
      if escape == "u" then
        local code = tonumber_(ssub(text, at + 2, at + 5), 16)
        if not code then fail("bad \\u escape") end
        pos = at + 6
        if code >= 0xD800 and code <= 0xDBFF and ssub(text, pos, pos + 1) == "\\u" then
          local low = tonumber_(ssub(text, pos + 2, pos + 5), 16)
          if low and low >= 0xDC00 and low <= 0xDFFF then
            code = 0x10000 + (code - 0xD800) * 0x400 + (low - 0xDC00)
            pos = pos + 6
          end
        end
        if code >= 0xD800 and code <= 0xDFFF then code = 0xFFFD end
        parts[#parts + 1] = utf8char(code)
      else
        local replacement = escapes[escape]
        if not replacement then fail("bad escape") end
        parts[#parts + 1] = replacement
        pos = at + 2
      end
    end
  end

  function value()
    skip()
    local c = ssub(text, pos, pos)
    if c == "{" then
      local t = {}
      objectTag[t] = true
      pos = pos + 1
      skip()
      if ssub(text, pos, pos) == "}" then pos = pos + 1 return t end
      while true do
        skip()
        if ssub(text, pos, pos) ~= '"' then fail("expected a key") end
        local key = str()
        skip()
        if ssub(text, pos, pos) ~= ":" then fail("expected ':'") end
        pos = pos + 1
        t[key] = value()
        skip()
        local sep = ssub(text, pos, pos)
        pos = pos + 1
        if sep == "}" then return t end
        if sep ~= "," then fail("expected ',' or '}'") end
      end
    elseif c == "[" then
      local t, n = {}, 0
      arrayTag[t] = true
      pos = pos + 1
      skip()
      if ssub(text, pos, pos) == "]" then pos = pos + 1 return t end
      while true do
        n = n + 1
        t[n] = value()
        skip()
        local sep = ssub(text, pos, pos)
        pos = pos + 1
        if sep == "]" then return t end
        if sep ~= "," then fail("expected ',' or ']'") end
      end
    elseif c == '"' then
      return str()
    elseif ssub(text, pos, pos + 3) == "true" then pos = pos + 4 return true
    elseif ssub(text, pos, pos + 4) == "false" then pos = pos + 5 return false
    elseif ssub(text, pos, pos + 3) == "null" then pos = pos + 4 return nil
    else
      local literal = smatch(text, "^-?%d+%.?%d*[eE]?[-+]?%d*", pos)
      if not literal or literal == "" then fail("unexpected character") end
      pos = pos + #literal
      local number = tonumber_(literal)
      if not number then fail("bad number") end
      -- JSON (like JS) can't tell 2 from 2.0: whole numbers are integers.
      return tointeger(number) or number
    end
  end

  local result = value()
  skip()
  if pos <= #text then fail("trailing characters") end
  return result
end

local function encodeString(s, out)
  if not utf8len(s) then error("script result contains a string that isn't valid UTF-8", 0) end
  out[#out + 1] = '"' .. sgsub(s, '[%c"\\]', function(c)
    if c == '"' then return '\\"' end
    if c == "\\" then return "\\\\" end
    if c == "\b" then return "\\b" end
    if c == "\f" then return "\\f" end
    if c == "\n" then return "\\n" end
    if c == "\r" then return "\\r" end
    if c == "\t" then return "\\t" end
    if sbyte(c) == 127 then return c end
    return sformat("\\u%04x", sbyte(c))
  end) .. '"'
end

local function encodeNumber(n, out)
  local integer = tointeger(n)
  if mathType(n) == "float" and (integer == nil or n ~= n) then
    error("Non-integer number in script result", 0)
  end
  out[#out + 1] = sformat("%d", integer)
end

local encodeValue

local function isSequence(t)
  local count, k = 0, rawNext(t)
  while k ~= nil do
    count = count + 1
    k = rawNext(t, k)
  end
  if count == 0 then return false, 0 end
  for i = 1, count do
    if rawget(t, i) == nil then return false, count end
  end
  return true, count
end

local function encodeTable(t, out, seen)
  if seen[t] then error("Cyclic table in script result", 0) end
  seen[t] = true
  local sequence, count = isSequence(t)
  if (arrayTag[t] and (sequence or count == 0)) or (not objectTag[t] and sequence) then
    out[#out + 1] = "["
    for i = 1, count do
      if i > 1 then out[#out + 1] = "," end
      encodeValue(rawget(t, i), out, seen)
    end
    out[#out + 1] = "]"
  else
    -- An object: keys become strings, in the predictable order.
    local keys, names = sortedKeys(t), {}
    out[#out + 1] = "{"
    for i, key in ipairs_(keys) do
      local name
      if type(key) == "string" then name = key
      elseif mathType(key) == "integer" then name = sformat("%d", key)
      elseif type(key) == "boolean" then name = tostring_(key)
      else error("script result has a non-integer number as a table key", 0) end
      if names[name] then error("script result has two keys that both become \"" .. name .. "\"", 0) end
      names[name] = true
      if i > 1 then out[#out + 1] = "," end
      encodeString(name, out)
      out[#out + 1] = ":"
      encodeValue(rawget(t, key), out, seen)
    end
    out[#out + 1] = "}"
  end
  seen[t] = nil
end

function encodeValue(v, out, seen)
  local kind = type(v)
  if v == nil then out[#out + 1] = "null"
  elseif kind == "boolean" then out[#out + 1] = v and "true" or "false"
  elseif kind == "number" then encodeNumber(v, out)
  elseif kind == "string" then encodeString(v, out)
  elseif kind == "table" then encodeTable(v, out, seen)
  else error("script result contains a " .. kind .. ", which can't become JSON", 0) end
end

local function encode(v)
  local out = {}
  encodeValue(v, out, {})
  return concat(out)
end

-- A host call made by the script: the decoding isn't the script's work, so
-- it isn't counted.
local function fromHost(json)
  return uncounted(decode, json)
end

---------------------------------------------------------------- sandbox

dofile, loadfile, io, os, package, collectgarbage, debug = nil, nil, nil, nil, nil, nil, nil

local rawLoad = load
-- Text chunks only: a binary chunk can break out of the sandbox.
function load(chunk, name, _, env)
  return rawLoad(chunk, name, "t", env)
end

function next(t, k)
  local keys = sortedKeys(t)
  local index = 0
  if k ~= nil then
    for i = 1, #keys do
      if keys[i] == k then index = i break end
    end
    if index == 0 then error("invalid key to 'next'", 2) end
  end
  for i = index + 1, #keys do
    local value = rawget(t, keys[i])
    if value ~= nil then return keys[i], value end
  end
  return nil
end

function pairs(t)
  local meta = getmetatable(t)
  if type(meta) == "table" and meta.__pairs then return meta.__pairs(t) end
  if type(t) ~= "table" then error("bad argument #1 to 'pairs' (table expected, got " .. type(t) .. ")", 2) end
  local keys, i = sortedKeys(t), 0
  return function()
    while true do
      i = i + 1
      local key = keys[i]
      if key == nil then return nil end
      local value = rawget(t, key)
      if value ~= nil then return key, value end
    end
  end, t, nil
end

-- Addresses ("table: 0x...") differ between hosts; show just the type.
function tostring(v)
  local kind = type(v)
  if kind == "table" or kind == "function" or kind == "thread" or kind == "userdata" then
    local meta = getmetatable(v)
    if type(meta) == "table" then
      if meta.__tostring then return tostring_(v) end
      if type(meta.__name) == "string" then return meta.__name end
    end
    return kind
  end
  return tostring_(v)
end

function log(...)
  local parts = {}
  for i = 1, select("#", ...) do parts[i] = tostring((select(i, ...))) end
  host.log(concat(parts, " "))
end
print = log

-- The seeded RNG every machine shares (room protocol 8.4).
function randomFloat() return host.randomFloat() + 0.0 end
function randomInt(min, max) return tointeger(host.randomInt(min, max)) end
function shuffleIndexes(length) return fromHost(host.shuffleIndexes(length, 1)) end
function getPieceMeta(pieceType, pieceId) return fromHost(host.pieceMeta(pieceType, pieceId)) end
function getAvailablePieces(pieceType) return fromHost(host.availablePieces(pieceType)) end

-- Lua 5.4 ranges: math.random() is a float in [0, 1), math.random(m) an
-- integer in [1, m], math.random(m, n) one in [m, n]. math.random(0) (a raw
-- 64-bit integer in Lua) is rejected: it can't round-trip through JSON.
do
  local safeMath = {}
  for k, v in rawNext, math do
    if k ~= "random" and k ~= "randomseed" then safeMath[k] = v end
  end
  math = safeMath
  local function integerArg(value, position)
    local integer = tointeger(value)
    if integer == nil then
      error("bad argument #" .. position .. " to 'random' (number has no integer representation)", 3)
    end
    return integer
  end
  function math.random(m, n)
    if m == nil and n == nil then return randomFloat() end
    local low, high
    if n == nil then
      low, high = 1, integerArg(m, 1)
      if high == 0 then error("bad argument #1 to 'random' (math.random(0) is not supported)", 2) end
    else
      low, high = integerArg(m, 1), integerArg(n, 2)
    end
    if low > high then error("bad argument #" .. (n == nil and 1 or 2) .. " to 'random' (interval is empty)", 2) end
    return randomInt(low, high + 1)
  end
  function math.randomseed() error("math.randomseed is disabled") end
end

-- require: the host finds the source; it's loaded here, in this thread, so
-- required code counts toward gas like everything else. Modules are cached
-- by resolved path, nil results cached as true (like Lua), cycles fail.
do
  local cache, loading = {}, {}
  local currentPath = host.entryPath
  function require(path)
    local found = fromHost(host.requireSource(path, currentPath))
    if not found.ok then error(found.error, 2) end
    local source = found.source
    local key = source.path
    if cache[key] ~= nil then return cache[key] end
    if source.type == "config" then
      cache[key] = source.value
      return source.value
    end
    if loading[key] then error("Circular require: " .. key, 2) end
    local chunk, loadError = rawLoad(source.content, "@" .. key, "t")
    if not chunk then error(loadError, 0) end
    loading[key] = true
    local previousPath = currentPath
    currentPath = key
    local ok, result = pcall(chunk)
    currentPath = previousPath
    loading[key] = nil
    if not ok then error(result, 0) end
    if result == nil then result = true end
    cache[key] = result
    return result
  end
end

---------------------------------------------------------------- run

local function failure(message)
  local out = {}
  encodeString(tostring_(message), out)
  return '{"ok":false,"error":' .. out[1] .. '}'
end

-- The purpose input, as the globals scripts read (decoded before gas starts).
local okInput, input = pcall(decode, host.input)
if not okInput then return failure(input) end
scriptPurpose = input.type
pieceType = input.pieceType
users = input.users
pieceTypes = input.pieceTypes
selection = input.input

startGas()
local ran, result = pcall(function()
  local chunk, loadError = rawLoad(host.script, "@script", "t")
  if not chunk then error(loadError, 0) end
  chunk()
  local entry = rawget(_G, host.method)
  if type(entry) ~= "function" then error("No " .. host.method .. " function defined in script", 0) end
  return entry()
end)
stopGas()

if not ran then
  local message = tostring_(result)
  if sfind(message, "Gas limit exceeded", 1, true) then message = "Script gas limit exceeded" end
  return failure(message)
end
local encoded, json = pcall(encode, result)
if not encoded then return failure(json) end
return '{"ok":true,"value":' .. json .. '}'
