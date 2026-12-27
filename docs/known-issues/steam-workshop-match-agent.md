# Steam Workshop Downloads Only Work in Native Games

`steam-workshop://<appId>/<itemId>` sources can only be downloaded by a game
that embeds the Rust SDK with the `download-full-steam-workshop` plugin. The
TS match agent has no Steam plugin, so it treats these sources as unhandled
and moves on to the next source in the lock.

## How it works for native games
1. The player opens Steam, then the game from Steam.
2. The game initialized Steam as its own app id and embeds the Rust SDK.
   It registers `SteamWorkshop::new(client)` on its piece store
   (`native/rust/plugins/src/download/full/steam_workshop`).
3. A room needs a Workshop piece. The plugin asks Steam to download the
   item, waits for it to install, and copies the files into the pieces
   folder. The normal version check runs.

For this to work, the player must own the game, Steam must be running, and
the item must belong to the game's app id and be public or unlisted.

## Why the match agent can't do the same
1. The player opens the match agent (process 1), Steam (process 2), and
   then the game from Steam (process 3).
2. The game asks the match agent to download a Workshop piece.
3. Process 1 has no Steam app identity, so Steam won't let it download
   Workshop items for any game.

Steam ties the API to the single app id a process starts as. That id comes
from Steam launching the process, a `SteamAppId` environment variable or a
`steam_appid.txt` file, and Steam then checks that the user owns that app.
Steam doesn't verify the binary, so process 1 *could* claim the game's app
id. But a process gets one app id for its whole lifetime, and the match
agent serves every game. The first Steam game would lock it to that app,
and the player would show as "playing" that game for as long as the agent
runs.

## Considered (2026-12-26)
- **One helper process per download.** The TS plugin spawns a small Rust
  binary with `SteamAppId=<appId>`, and the binary downloads, copies and
  exits. Costs:
  - shipping prebuilt binaries plus `libsteam_api` for every OS and arch
  - checking the Steamworks redistribution terms
  - fitting native binaries into plugin installation and manifest pinning
  - the player briefly showing as "playing" the game during downloads
- **Delegating to the game.** The agent asks the connected game to fetch
  sources it can't handle, then copies and verifies the folder the game
  returns. This needs a new agent↔game request and client support, and a
  Rust client for the match agent's API. See `docs/v2/delegated-sources.md`
  (shelved).

Both were judged more trouble than they're worth for now.

## Impact
- A Steam game that uses the match agent instead of embedding the Rust SDK
  can't rely on Workshop sources.
- A roster lock mixing native and match-agent players needs a second,
  non-Steam source for each Workshop piece (e.g. the Roster Lock website),
  or the match-agent players can't download it.
- Separately, Workshop only serves an item's latest version, so even native
  games need that second source once an author updates an item (see
  `docs/v2/rust-sdk.md` §4.4).
