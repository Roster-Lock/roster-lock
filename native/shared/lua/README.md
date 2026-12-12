# Shared Lua runtime

Every Roster Lock host runs selection scripts the same way: this Lua 5.4
build, running `runner.lua`. Because the binary and the runner are shared,
scripts give identical results - and use identical gas - in every
implementation.

| File | What it is |
|---|---|
| `glue.wasm` | Lua 5.4 compiled to WebAssembly by emscripten, taken unchanged from [wasmoon](https://github.com/ceifa/wasmoon) 1.16.0 (`dist/glue.wasm`, MIT license). SHA-256 `95f3f19ddb740125883bc41d5ec670cd0828e7b58c8bdad385323cbff497b55c`. |
| `runner.lua` | The runner every host executes: sandbox, gas limit, ordered `pairs`/`next`, Lua 5.4 `math.random`, `require`, and the JSON codec. Its header documents the host contract. Runtime version 2. |

## Hosts

- **TypeScript** (`plugins/untrusted/script/lua`) runs it through wasmoon,
  pinned to exactly 1.16.0. Its tests check that wasmoon's `glue.wasm` still
  matches this copy and that its embedded runner matches `runner.lua`
  (`pnpm run sync-runner` regenerates it).
- **Rust** (`native/rust`) embeds both files and runs `glue.wasm` with
  wasmtime, implementing emscripten's imports itself.

## Determinism rules a host must follow

- **Fresh Lua state per script run**, created with the clock reading **0**.
  Lua seeds its string hashing from the time and heap addresses; scripts
  can't observe it (see the next point), but a fixed seed removes the
  variable entirely.
- `runner.lua` makes `pairs`/`next` iterate in a defined order (numbers
  ascending, then strings by byte, then false before true) and hides table
  addresses from `tostring`, so nothing a script sees depends on the hash
  seed or the host's allocations.

Changing either file can change script results: bump the runners'
`runtimeVersion` when it does.
