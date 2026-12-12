# Native room clients

Implementations of the Roster Lock room client in other languages, for games
that join relay rooms themselves instead of going through a match-agent.

- **`client/<lang>`** (elsewhere in the repo) talks to a running match-agent.
- **`native/<lang>`** *is* the room client: it speaks the relay protocol,
  validates selections, runs selection scripts and fetches pieces.

| Language | Folder | Status |
|---|---|---|
| Rust | [`rust/`](rust/) | passes every conformance check (deterministic and room protocol) and completes rooms on a live relay (`relay_client::run_room`), downloading and verifying the final selection's pieces into a local piece store. Next: C ABI |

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
  core/      roster-lock-core: all logic, no I/O; pieces::LocalPieceStore
             works through Filesystem and download-plugin traits
  plugins/   roster-lock-plugins: laid out like the TypeScript plugins/ tree,
             one cargo feature per plugin (nothing on by default)
    src/untrusted/script/lua     feature untrusted-script-lua
    src/untrusted/config/json    feature untrusted-config-json
    src/download/protocol/http   feature download-protocol-http (https, http://localhost)
    src/download/compression/gzip  feature download-compression-gzip
    src/download/archive/tar     feature download-archive-tar
    src/download/archive/zip     feature download-archive-zip
  full/      roster-lock: bundled I/O - filesystem::StdFilesystem,
             default_download_plugins(), relay_client::run_room (feature
             relay-client: WebSocket, worker threads) - and forwards the
             plugin features, so a game picks plugins at build time, e.g.
             roster-lock = { default-features = false, features = ["untrusted-script-lua"] }
```

## The Rust piece store

`LocalPieceStore` keeps pieces in a folder, no database:
`<engine>/<pieceType>/<logic[..24]>-<media[..24]>/` holds a piece's files, and a
sibling `<dir>.piece.json` marks it complete. A download is extracted into
`<dir>.partial/`, its version checked against the lock, then renamed into place.
Lookup order is store, then bundled folders (same layout, read-only, verified
once per run), then each download source in turn. Processors come from the
downloaded file's name (`piece.tar.gz` is gunzipped, then untarred), and
archive entries that are absolute or climb out with `..` fail the download.
