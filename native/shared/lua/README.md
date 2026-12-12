# Shared Lua runtime

Selection scripts run in Lua 5.4 through `runner.lua`. What
matters is that each implementation is **predictable**: every machine
running it gets the same result and gas use. Implementations don't have to
match each other - games using the Rust library don't share rooms with the
TypeScript match-agent - but sharing the runner keeps script behaviour easy
to reason about across both.

`runner.lua` is the runner every host executes in Lua 5.4: the sandbox, the
gas limit, ordered `pairs`/`next`, Lua 5.4 `math.random`, `require`, and
the JSON codec. Its header documents the host contract. Runtime version 2.

## Hosts

- **TypeScript** (`plugins/untrusted/script/lua`) runs it through wasmoon,
  pinned to an exact version so every match-agent runs the same Lua build.
  Its tests check that its embedded runner matches `runner.lua`
  (`pnpm run sync-runner` regenerates it).
- **Rust** (`native/rust/plugins`, feature `untrusted-script-lua`) embeds
  it and runs it in native Lua 5.4 (vendored by mlua), with a memory cap.

## Determinism rules a host must follow

- **A fresh Lua state per script run.** Lua seeds its string hashing from
  the time and heap addresses, so table layouts differ between runs; the
  runner makes sure nothing a script sees or pays gas for depends on that
  (next points). Hosts that can, also freeze the clock while creating the
  state (the TypeScript host reads 0).
- `runner.lua` makes `pairs`/`next` iterate in a defined order (numbers
  ascending, then strings by byte, then false before true) and hides table
  addresses from `tostring`, so nothing a script sees depends on the hash
  seed or the host's allocations. Sorting keys for `pairs` isn't counted
  toward gas, since how long a sort takes depends on the starting order.
- The runner captures every function it uses before the script runs, so a
  script that replaces `string.find`, `ipairs` and so on can't make the
  runner's uncounted work run script code.

Changing `runner.lua` (or a host's Lua build) can change script results:
bump that runner's `runtimeVersion` when it does.
