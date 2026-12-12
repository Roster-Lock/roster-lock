# Native room clients

Implementations of the Roster Lock room client in other languages, for games
that join relay rooms themselves instead of going through a match-agent.

- **`client/<lang>`** (elsewhere in the repo) talks to a running match-agent.
- **`native/<lang>`** *is* the room client: it speaks the relay protocol,
  validates selections, runs selection scripts and fetches pieces.

| Language | Folder | Status |
|---|---|---|
| Rust | [`rust/`](rust/) | passes every conformance check (deterministic and room protocol) and completes rooms on a live relay (`relay_client::run_room`). Next: the piece store, download plugins, C ABI |

## Requirements for every implementation

- **Predictable, not identical.** Every machine running the same
  implementation must reach the same results. Implementations don't have to
  match each other: games built on a native library don't share rooms with
  the TypeScript match-agent.

- **The wire protocol** is [docs/v2/room-protocol-v1.md](../docs/v2/room-protocol-v1.md).
  The Rust design notes are in [docs/v2/rust-sdk.md](../docs/v2/rust-sdk.md).
- **Conformance.** Each implementation ships a *conformance adapter*: a small
  program that answers the JSON-lines requests described in
  [core/machine-conformance/src/adapter-protocol.ts](../core/machine-conformance/src/adapter-protocol.ts).
  `core/machine-conformance` runs every check against each adapter and
  compares the answers with the TypeScript reference. An implementation is
  only as done as the checks it passes; checks for ops an adapter doesn't
  implement yet are skipped.
- **Shared assets** that must be byte-identical across languages live in
  [`shared/`](shared/): the Lua 5.4 WebAssembly build and `runner.lua` every
  host runs scripts with ([shared/lua/README.md](shared/lua/README.md)).

## Running the conformance suite against an implementation

```sh
cd core/machine-conformance
pnpm test            # runs the TS adapter, plus each native adapter whose toolchain is installed
```

## Rust layout

```
rust/
  core/      roster-lock-core: all logic, no I/O
  plugins/   roster-lock-plugins: laid out like the TypeScript plugins/ tree,
             one cargo feature per plugin (nothing on by default)
    src/untrusted/script/lua     feature untrusted-script-lua
    src/untrusted/config/json    feature untrusted-config-json
    src/download/...             (protocols, compressions, archives: next)
  full/      roster-lock: bundled I/O - relay_client::run_room (feature
             relay-client: WebSocket, worker threads) - and forwards the
             plugin features, so a game picks plugins at build time, e.g.
             roster-lock = { default-features = false, features = ["untrusted-script-lua"] }
```
