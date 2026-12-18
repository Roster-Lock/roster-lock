# Shared Lua runtime

Selection scripts run in Lua 5.4 through the runner in `runner/`. What
matters is that each implementation is **predictable**: every machine
running it gets the same result and gas use. Implementations don't have to
match each other - games using the Rust library don't share rooms with the
TypeScript match-agent - but sharing the runner keeps script behaviour easy
to reason about across both.

The runner is what every host executes in Lua 5.4: the sandbox, the gas
limit, ordered `pairs`/`next`, Lua 5.4 `math.random`, `require`, and the
JSON codec. Runtime version 2. It's kept in parts that every host joins, in
this order, into one chunk named `runner.lua`:

1. `runner/prelude.lua` - the host contract (in its header), the helpers
   captured before any script runs, and gas counting.
2. `runner/keys.lua` - the order tables' keys are visited in, and the
   ordered `next`/`pairs` scripts get.
3. `runner/json.lua` - the JSON codec.
4. `runner/sandbox.lua` - the sandbox, `require`, and running the script.

They're one chunk, not modules: later parts use the earlier parts' locals,
and the gas hook tells runner code from script code by the chunk's name.
The joined chunk's line numbers show up in some error messages a script can
see, so moving lines between parts (or adding lines above one) can change
script results. Adding or reordering a part means changing the list in both
hosts (`RUNNER_PARTS` in the TypeScript sync script, `RUNNER_LUA` in the
Rust plugin).

## Hosts

- **TypeScript** (`plugins/untrusted/script/lua`) runs it through wasmoon,
  pinned to an exact version so every match-agent runs the same Lua build.
  Its tests check that its embedded runner matches the joined parts
  (`pnpm run sync-runner` regenerates it).
- **Rust** (`native/rust/plugins`, feature `untrusted-script-lua`) embeds
  it and runs it in native Lua 5.4 (vendored by mlua), with a memory cap.

## Determinism rules a host must follow

- **A fresh Lua state per script run.** Lua seeds its string hashing from
  the time and heap addresses, so table layouts differ between runs; the
  runner makes sure nothing a script sees or pays gas for depends on that
  (next points). Hosts that can, also freeze the clock while creating the
  state (the TypeScript host reads 0).
- The runner makes `pairs`/`next` iterate in a defined order (numbers
  ascending, then strings by byte, then false before true) and hides table
  addresses from `tostring`, so nothing a script sees depends on the hash
  seed or the host's allocations. Sorting keys for `pairs` isn't counted
  toward gas, since how long a sort takes depends on the starting order.
- The runner captures every function it uses before the script runs, so a
  script that replaces `string.find`, `ipairs` and so on can't make the
  runner's uncounted work run script code.

Changing the runner (or a host's Lua build) can change script results:
bump that runner's `runtimeVersion` when it does.
