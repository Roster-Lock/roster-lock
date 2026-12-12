# Native room clients

Implementations of the Roster Lock room client in other languages, for games
that join relay rooms themselves instead of going through a match-agent.

- **`client/<lang>`** (elsewhere in the repo) talks to a running match-agent.
- **`native/<lang>`** *is* the room client: it speaks the relay protocol,
  validates selections, runs selection scripts and fetches pieces.

| Language | Folder | Status |
|---|---|---|
| Rust | [`rust/`](rust/) | passes every deterministic conformance check (canonical JSON, crypto, piece versions, script RNG, Lua scripts, `runSelection`). Next: the room state machine, piece store, plugins, C ABI |

## Requirements for every implementation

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
