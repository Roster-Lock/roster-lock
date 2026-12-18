# hardcode-quick matchmaker

A quick-match matchmaker for one hard-coded roster lock. The first two
machines waiting are put in a relay room together, delegated to the game
coordinator at `GAME_COORDINATOR_URL`.

| Route | |
|---|---|
| `GET /lock` | `{ lock, rosterConfigHash }` - the lock every match uses |
| `POST /join` | `{ machineId, displayName, publicKey, timestamp, signature }`, signed over `{ service: "join-queue", machineId, displayName, rosterHash, timestamp, publicKey }` |
| `GET /status/:rosterHash?publicKey&timestamp&signature` | `waiting`, or `{ status: "matched", roomId, url }` (signed over `{ service: "queue-status", rosterConfigHash, timestamp, publicKey }`) |
| `POST /leave` | signed over `{ service: "leave-queue", rosterConfigHash, publicKey }` |

Signatures are a machine key's Ed25519 signature over the canonical JSON of
the object shown (Roster Lock's `sign_service_request` / `rl_sign_service_request`).
Timestamps may be up to 10 seconds old.

| Environment | |
|---|---|
| `PORT` | |
| `LOCK_FILE` | the lock (JSON) |
| `RELAY_SERVER_URL`, `PUBLIC_RELAY_SERVER_URL` | the relay, as this service and as players reach it |
| `GAME_COORDINATOR_URL`, `COORDINATOR_API_KEY` | the coordinator rooms are delegated to, and the key the two share |
| `KEYS_FILE` | where the matchmaker's own keys are kept (default `/data/signature-keys/matchmaker-keys.json`) |
| `RELAY_ADMIN_USERNAME`, `RELAY_ADMIN_PASSWORD`, `MATCHMAKER_NAME` | optional: register with the relay at startup |

**Note:** the queue (`src/queue.ts`) started as a copy of
`examples/services/matchmaker/custom-quick`'s, which takes each player's lock
from their join request instead. The two are kept separate for now; a fix to
one queue likely belongs in the other.
