# Full Local Example - Match Lock

This example demonstrates a complete local setup of the Match Lock system with:
- **Relay Server**: Cloudflare Workers-compatible relay using Hono
- **Matchmaking Server**: Simple queue-based matchmaking (pairs 2 users)
- **Game Server**: WebRTC signaling and game coordination

## Architecture

```
┌─────────────┐
│   Client    │
└──────┬──────┘
       │
       ├──────────────────────────────────┐
       │                                  │
       v                                  v
┌──────────────────┐            ┌─────────────────┐
│  Matchmaking     │            │   Game Server   │
│  Server          │            │   (WebRTC)      │
│  Port: 7344      │            │   Port: 7345    │
└────────┬─────────┘            └────────┬────────┘
         │                               │
         │         ┌─────────────────┐   │
         └────────>│  Relay Server   │<──┘
                   │  Port: 7343     │
                   └─────────────────┘
```

## Quick Start

### Prerequisites
- Node/pnpm set up for this monorepo (`pnpm install` at the repo root)
- Docker and Docker Compose, only for `--docker`
- Ports 7342, 7343, 7344, 7345 available

### Running the Services

```bash
cd examples/full-local/integration
pnpm start-services                      # local processes, until Ctrl+C
pnpm start-services --docker             # or through docker compose
pnpm start-services --relay cloudflare   # local, with the Cloudflare relay under wrangler dev
```

This starts every service, registers the matchmaker with the relay, and keeps
them running until Ctrl+C, with fresh state on every start. Configuration
(admin login, the coordinator's api key) is in `services/env-vars/*.env`.
Docker's URLs are in `internal-urls.env`; local mode puts everything on
localhost (`integration/src/services.ts`).

`docker compose up --build` from `examples/full-local` also works on its own:
its one-shot `register-matchmaker` service registers the matchmaker once the
relay and matchmaker are healthy.

`pnpm start` runs the whole thing - services, match-agent and two headless
players - and tears it down again (`pnpm start -- --docker` /
`--relay cloudflare` work there too). `pnpm run-game` runs just match-agent
and the players against services already started with `pnpm start-services`.

The services:
- Download Provider: http://localhost:7342
- Relay Server: http://localhost:7343
- Matchmaking Server: http://localhost:7344
- Game Server: http://localhost:7345

### Testing the Services

1. **Check Health**:
```bash
curl http://localhost:7343/api/v1/
curl http://localhost:7344/health
curl http://localhost:7345/health
```

2. **Join Matchmaking Queue**:
```bash
# User 1
curl -X POST http://localhost:7344/join \
  -H "Content-Type: application/json" \
  -d '{"userId": "user1"}'

# User 2 (will trigger a match)
curl -X POST http://localhost:7344/join \
  -H "Content-Type: application/json" \
  -d '{"userId": "user2"}'
```

3. **Check Queue Status**:
```bash
curl http://localhost:7344/queue
```

4. **Create Game Session**:
```bash
curl -X POST http://localhost:7345/session/create \
  -H "Content-Type: application/json" \
  -d '{"matchId": "match-123", "users": ["user1", "user2"]}'
```

5. **Connect to WebRTC Signaling**:
```bash
# Use a WebSocket client to connect to:
ws://localhost:7345/signaling?sessionId=<sessionId>&userId=<userId>
```

## Services

### Download Provider (Port 7342)
- Serves piece tarballs and file listings
- Health check: `/health`

### Relay Server (Port 7343)
- Manages room connections using Durable Objects
- Serves the React client UI
- Handles WebSocket connections for real-time communication
- API: `/api/v1/`

### Matchmaking Server (Port 7344)
- Simple queue-based matchmaking
- Pairs users when 2 are available
- Endpoints:
  - `POST /join` - Join matchmaking queue
  - `POST /leave` - Leave matchmaking queue
  - `GET /queue` - Get queue status
  - `GET /health` - Health check

### Game Server (Port 7345)
- WebRTC signaling server
- Manages game sessions
- Coordinates peer-to-peer connections
- Endpoints:
  - `POST /session/create` - Create new game session
  - `GET /sessions` - List active sessions
  - `GET /health` - Health check
  - `WS /signaling` - WebSocket for WebRTC signaling

## Development

### Running Individual Services

```bash
# Relay Server
cd ../../core/relay-server
npm install
npm run dev

# Matchmaking Server
cd services/matchmaking
npm install
npm run dev

# Game Server (shared: examples/services/game-coordinator/webrtc)
cd ../services/game-coordinator/webrtc
npm install
npm run dev
```

### Stopping Services

```bash
docker-compose down
```

### Viewing Logs

```bash
# All services
docker-compose logs -f

# Specific service
docker-compose logs -f relay-server
docker-compose logs -f matchmaking-server
docker-compose logs -f game-server
```

## Next Steps

- [x] Create game client UI
- [x] Implement roster lock configuration
- [x] Add match agent integration
- [x] Build simple game with assets
- [x] Add pregame loading screen
- [x] Implement WebRTC peer connections

## Notes

- This is a development setup and should not be used in production
- The relay server uses `wrangler dev` which simulates Cloudflare Workers locally
- WebRTC connections are peer-to-peer; the game server only handles signaling
- Matchmaking is very simple (first 2 users) - extend for more complex logic

