# Mugen / Ikemen GO end-to-end example

Drives `@roster-lock/game-launcher-ikemen-go` all the way through match-agent:
login, create/join a room, make a selection, sync + download over the relay,
and **launch two real Ikemen GO windows** on your machine, one connecting to
the other over direct-tcp via the direct-IP coordinator
(`@roster-lock/direct-ip-coordinator-server`, run locally with wrangler).

This is an interactive test, not a headless/CI-safe one - it needs a display
for the two game windows, and you play the match.

## Prerequisites

- Node/pnpm set up for this monorepo (`pnpm install` at the repo root).
- Docker and Docker Compose, only for `--docker`.
- Internet access: each match-agent downloads Ikemen GO's current release
  from GitHub (ikemen-go's `getBinary`). No local install needed.

## Running it

```sh
cd examples/mugen/integration
pnpm run cli run
```

This will:
1. Build match-agent, then start the services - download-provider,
   relay-room, auth-naive, titled-room, and direct-ip-coordinator - as local
   processes (`run -- --docker` for docker compose, `run -- --relay
   cloudflare` for the Cloudflare relay instead of the single-host one).
2. Build match-agent and start **one per player**, like two real machines:
   each in its own temporary folder (pieces, plugins and their data,
   config) - nothing under `~/roster-lock` is touched.
3. Have each match-agent install, from this checkout rather than npm (the
   published plugins lag behind): ikemen-go, the TS/JSON script and config
   plugins, http + tar for downloading pieces, and
   highest-winrate-locally (piece-selection-sort) to record results. Then
   each has ikemen-go download and install Ikemen GO itself (`getBinary`),
   and sets that player's hosting settings - the host "Likes Hosting".
4. (Done as the services start, in step 1.) titled-room is registered as a
   matchmaker with relay-room's admin API. The
   direct-ip-coordinator isn't registered: relay-room trusts whatever
   coordinator a registered matchmaker names in its signed create-room call
   (webhook URLs plus a per-room key derived from an api key the two share,
   so relay-room never holds the api key itself). titled-room itself has
   no admin API of its own - it only ever offers ikemen-go, so which game
   launcher it allows and its coordinator are hardcoded/env-configured (see
   `examples/mugen/services/titled-room/src/game-launchers.ts`,
   `titled-room.env`'s `IKEMEN_COORDINATOR_TYPE`, the coordinator URLs in
   `internal-urls.env` (docker) or `integration/src/services.ts` (local),
   and `coordinator.env`'s `COORDINATOR_API_KEY`).
5. Register and log in two simulated players against auth-naive, create/join
   a room on titled-room (one round of `single` - one character a side), make
   a random selection each (`roster-locks/mugen-single.roster-lock.json`),
   and mark ready.
6. Start the room once both are ready; each player's match-agent syncs
   selections and downloads the real MUGEN pieces (`pieces/`) over the relay.
7. Call each match-agent's `startGame` - each spawning a real `Ikemen_GO`
   from its own install. Both starts negotiate with direct-ip-coordinator,
   which only answers once both players have registered; on one computer it
   has them connect over localhost (see
   `services/direct-ip-coordinator`).
8. **You play the round.** The script waits for both games to end and checks
   the result was recorded: both match-agents' games report the same result,
   both counted the game in their piece-selection-sort stats, and the
   winner's added the win. Then it stops the match-agents and the services,
   exiting non-zero if anything wasn't recorded.

## Fast iteration

```sh
pnpm start-services   # the services + titled-room's registration, until Ctrl+C
```

Useful when you only want the backing services up (e.g. to poke at
titled-room's own room/matchmaking API directly) without running the full
player flow. Takes `--docker`, `--relay cloudflare` and `--quiet`.
`docker compose up --build` from `examples/mugen` works on its own too: its
one-shot `register-matchmaker` service registers titled-room.

## Cleaning up

Nothing to do: Ctrl+C on `run` or `start-services` stops every service
(twice skips the graceful shutdown) and removes their state - local
services keep theirs in a temp folder, docker mode runs `docker compose
down`. Every start begins with empty databases, so titled-room is always
registered afresh.
