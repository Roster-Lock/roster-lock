-- (runner part 2 of 4: joined after prelude.lua, uses its locals - see ../README.md)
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
