-- (runner part 4 of 4: joined after json.lua - see ../README.md)
---------------------------------------------------------------- sandbox

dofile, loadfile, io, os, package, collectgarbage, debug = nil, nil, nil, nil, nil, nil, nil

local rawLoad = load
-- Text chunks only: a binary chunk can break out of the sandbox.
function load(chunk, name, _, env)
  return rawLoad(chunk, name, "t", env)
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
