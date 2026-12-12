# Shared Lua runtime

Selection scripts run as this Lua 5.4 build running `runner.lua`. What
matters is that each implementation is **predictable**: every machine
running it gets the same result and gas use. Implementations don't have to
match each other - games using the Rust library don't share rooms with the
TypeScript match-agent - but sharing the runner keeps script behaviour easy
to reason about across both.

| File | What it is |
|---|---|
| `glue.wasm` | Lua 5.4 compiled to WebAssembly by emscripten, taken unchanged from [wasmoon](https://github.com/ceifa/wasmoon) 1.16.0 (`dist/glue.wasm`, MIT license, see `LICENSE.wasmoon`). The Rust host embeds this copy. |
| `runner.lua` | The runner hosts execute: sandbox, gas limit, ordered `pairs`/`next`, Lua 5.4 `math.random`, `require`, and the JSON codec. Its header documents the host contract. Runtime version 2. |

## Hosts

- **TypeScript** (`plugins/untrusted/script/lua`) runs it through wasmoon,
  pinned to an exact version so every match-agent runs the same Lua build.
  Its tests check that its embedded runner matches `runner.lua`
  (`pnpm run sync-runner` regenerates it).
- **Rust** (`native/rust/plugins`, feature `untrusted-script-lua`) embeds
  both files and runs `glue.wasm` with wasmtime, implementing emscripten's
  imports itself.

## Determinism rules a host must follow

- **Fresh Lua state per script run**, created with the clock reading **0**.
  Lua seeds its string hashing from the time and heap addresses; scripts
  can't observe it (see the next point), but a fixed seed removes the
  variable entirely.
- `runner.lua` makes `pairs`/`next` iterate in a defined order (numbers
  ascending, then strings by byte, then false before true) and hides table
  addresses from `tostring`, so nothing a script sees depends on the hash
  seed or the host's allocations.

Changing `runner.lua` (or a host's Lua build) can change script results:
bump that runner's `runtimeVersion` when it does.
