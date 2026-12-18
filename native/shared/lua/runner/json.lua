-- (runner part 3 of 4: joined after keys.lua, uses its locals - see ../README.md)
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
