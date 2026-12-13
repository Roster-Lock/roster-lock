#!/usr/bin/env node
// Fast repro for the real signaling path: reuses the REAL client code
// (prepareWebRTCRoom from game-headless) and the REAL server code
// (WebRTCRoom + handleWebSocket from examples/services/game-coordinator/webrtc) directly, wired together
// over a plain local WebSocket server - no docker, no matchmaking, no piece
// download, no HTTP webhook. Room creation and client connection happen
// in-process, so this runs in ~1-2s instead of the 30-90s a full pipeline
// run costs, while still exercising the exact signaling/negotiation code
// that's hanging in the real pipeline.
//
// Usage:
//   node real-signaling.js
//   ROOM_DELAY_MS=3000 node real-signaling.js   # delay room creation, to test the connect-retry race
//   LOG_LEVEL=Debug node real-signaling.js       # verbose libdatachannel logs

const { WebSocketServer } = require("ws");
const { generateKeyPair } = require("@roster-lock/ts-client");

const PORT = 0; // let the OS pick a free port
const ROOM_DELAY_MS = process.env.ROOM_DELAY_MS ? Number(process.env.ROOM_DELAY_MS) : 0;
const TIMEOUT_MS = process.env.TIMEOUT_MS ? Number(process.env.TIMEOUT_MS) : 30000;

async function main() {
  const server = require("http").createServer();
  const wss = new WebSocketServer({ server, path: "/signaling" });
  await new Promise((resolve) => server.listen(PORT, "127.0.0.1", resolve));
  const port = server.address().port;

  // Set GAME_SERVER before requiring datachannel-room.js - it reads
  // process.env.GAME_SERVER once, at module load time.
  process.env.GAME_SERVER = `ws://127.0.0.1:${port}/signaling`;
  // game-headless's globals require these at load; this script never uses them.
  for (const name of ["PUBLIC_RELAY_SERVER_URL", "MATCH_AGENT_URL", "PUBLIC_MATCHMAKER_URL"]) {
    process.env[name] ??= "http://127.0.0.1:1";
  }
  process.env.MATCH_AGENT_AUTH ??= "unused";

  const { WebRTCRoom } = require("@roster-lock/game-coordinator-webrtc/dist/WRTCRoom");
  const { handleWebSocket } = require("@roster-lock/game-coordinator-webrtc/dist/ws-router");
  const { prepareWebRTCRoom } = require("@roster-lock/headless-game-example/dist/steps/3-game/datachannel-room");

  wss.on("connection", (ws, req) => handleWebSocket(ws, req));

  const roomId = "test-room-" + Date.now();
  const [userA, userB] = await Promise.all([generateKeyPair(), generateKeyPair()]);

  const users = [
    { userId: "player-a", publicKey: userA.publicKey, displayName: "Player A" },
    { userId: "player-b", publicKey: userB.publicKey, displayName: "Player B" },
  ];

  function createRoom() {
    console.log(`Creating room ${roomId}`);
    // The relay's room-complete webhook body, as the coordinator receives it.
    WebRTCRoom.createRoom({
      matchmakerId: "test-matchmaker",
      roomId,
      rosterConfigHash: "test-hash",
      machines: users.map((u) => ({
        machineId: u.userId, publicKey: u.publicKey, displayName: u.displayName, playerCount: 1,
      })),
      pluginManifestCommit: null,
      webhookKeyNonce: "test-nonce",
    });
  }

  if (ROOM_DELAY_MS > 0) {
    console.log(`Delaying room creation by ${ROOM_DELAY_MS}ms to test the connect-retry race...`);
    setTimeout(createRoom, ROOM_DELAY_MS);
  } else {
    createRoom();
  }

  const relayRoomConfig = { url: `http://127.0.0.1:${port}`, roomId };

  async function runPlayer(label, userId, keys) {
    const currentUser = { userId, keys, displayName: label };
    console.log(`[${label}] connecting...`);
    const start = Date.now();
    const room = await prepareWebRTCRoom(relayRoomConfig, users, currentUser);
    console.log(`[${label}] room ready in ${Date.now() - start}ms`);
    return room;
  }

  const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error(`TIMEOUT after ${TIMEOUT_MS}ms`)), TIMEOUT_MS));

  const start = Date.now();
  const [roomA, roomB] = await Promise.race([
    Promise.all([
      runPlayer("player-a", "player-a", { publicKey: userA.publicKey, privateKey: userA.privateKey }),
      runPlayer("player-b", "player-b", { publicKey: userB.publicKey, privateKey: userB.privateKey }),
    ]),
    timeout,
  ]);
  console.log(`Both PeerRooms ready in ${Date.now() - start}ms - now exchanging real messages...`);

  const received = { a: [], b: [] };
  let resolveMessages;
  const messagesDone = new Promise((resolve) => { resolveMessages = resolve; });
  function check() {
    if (received.a.some(m => m.hello === "from b") && received.b.some(m => m.hello === "from a")) resolveMessages();
  }
  roomA.onAction((userId, body) => {
    console.log(`[player-a] received action from ${userId}: ${JSON.stringify(body)}`);
    received.a.push(body);
    check();
  });
  roomB.onAction((userId, body) => {
    console.log(`[player-b] received action from ${userId}: ${JSON.stringify(body)}`);
    received.b.push(body);
    check();
  });
  roomA.broadcastAction({ hello: "from a" });
  roomB.broadcastAction({ hello: "from b" });

  await Promise.race([messagesDone, timeout]);
  console.log(`SUCCESS: real signaling + WebRTC + message exchange all confirmed in ${Date.now() - start}ms`);
  process.exit(0);
}

main().catch((e) => {
  console.error("FAILURE:", e);
  process.exit(1);
});
