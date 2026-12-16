# Native room clients

Implementations of the Roster Lock room client in other languages, for games
that join relay rooms themselves instead of going through a match-agent.

- **`client/<lang>`** (elsewhere in the repo) talks to a running match-agent.
- **`native/<lang>`** *is* the room client: it speaks the relay protocol,
  validates selections, runs selection scripts and fetches pieces.
- **`native/wrappers/<engine>`** exposes the Rust one to a game engine
  (Godot so far); see [wrappers/README.md](wrappers/README.md).

| Language | Folder | Status |
|---|---|---|
| Rust | [`rust/`](rust/) | passes every conformance check (deterministic and room protocol) and completes rooms on a live relay (`relay_client::run_room`), downloading and verifying the final selection's pieces into a local piece store. C interface: `librosterlock` + `rust/c/include/roster_lock.h`; a C machine completes rooms with a Rust one on a live relay. Next: game-supplied plugins and storage over the C interface |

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
  [`shared/`](shared/): the Lua 5.4 WebAssembly build and the Lua runner every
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
             works through Filesystem, PieceIndex and download-plugin traits
  plugins/   roster-lock-plugins: laid out like the TypeScript plugins/ tree,
             one cargo feature per plugin (nothing on by default)
    src/untrusted/script/lua     feature untrusted-script-lua
    src/untrusted/config/json    feature untrusted-config-json
    src/download/protocol/http   feature download-protocol-http (https, http://localhost)
    src/download/compression/gzip  feature download-compression-gzip
    src/download/archive/tar     feature download-archive-tar
    src/download/archive/zip     feature download-archive-zip
  full/      roster-lock: bundled I/O - filesystem::StdFilesystem,
             sqlite_index (feature piece-store-sqlite), open_piece_store(),
             default_download_plugins(), relay_client::run_room (feature
             relay-client: WebSocket, worker threads) - and forwards the
             plugin features, so a game picks plugins at build time, e.g.
             roster-lock = { default-features = false, features = ["untrusted-script-lua"] }
  c/         roster-lock-c: librosterlock (.so/.dylib/.dll and static) and
             include/roster_lock.h - the C interface; same plugin features
```

## The C interface

`native/rust/c` builds `librosterlock`; `include/roster_lock.h` documents
every call. It's its own crate (the SDK doc put it inside `full`) so Rust
games depending on `roster-lock` don't build a C library.

- JSON strings for everything structured, opaque handles, `rl_status` +
  `rl_last_error()`, library-allocated strings released with `rl_free`.
- **The library's room client:** `rl_pieces_open` + `rl_room_client_start`,
  then poll `rl_room_client_next_event`. See
  [`rust/c/examples/room.c`](rust/c/examples/room.c).
- **The game's own networking:** `rl_relay_urls` / `rl_relay_parse_machines`,
  then `rl_room_new`, feed frames with `rl_room_handle_frame`, send
  `rl_room_next_outgoing`, run `rl_room_next_job` jobs with `rl_job_run`
  on any thread and hand results back with `rl_room_complete_job`.
- Not yet: plugins, filesystems and piece indexes implemented by the game in C
  (SDK doc 4.4); the built-in ones are used.

```sh
cd native/rust && cargo build --release -p roster-lock-c
cc game.c -Ic/include -Ltarget/release -lrosterlock
```

## The Rust piece store

A pieces folder holds `<engine>/<pieceType>/<ulid>/` per piece, plus
`rosterlock.sqlite3.db` recording which folder holds which piece (keyed by the
full version hashes, so path length doesn't depend on them) - the same shape
as the TS match-agent's store. `roster_lock::open_piece_store` opens one.

- **Lookup order:** the pieces folder, then bundled folders, then each
  download source in turn.
- **Bundled folders** are copies of a pieces folder (files and database), e.g.
  shipped with the game. They're opened read-only, and a piece's files are
  verified against the lock once per run before being used in place.
- **Downloads** are written into a fresh folder, version-checked, then marked
  complete; a complete folder is never rewritten. Archive entries that are
  absolute or climb out with `..` fail the download.
- **Several running games may share one pieces folder.** A download is claimed
  in the database; other processes wait for it instead of downloading the
  piece again. A thread keeps each claim alive while its download runs; a
  claim not kept alive for the stale time (30 seconds unless the game passes
  its own to `open_piece_store`) is from a process that died and is taken
  over, so a crashed game delays others by at most that, never blocks them.
- A game with its own storage implements `PieceIndex` and `Filesystem` from
  `roster_lock_core::pieces` instead (turn off the `piece-store-sqlite`
  feature).
