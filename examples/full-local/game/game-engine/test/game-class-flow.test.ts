import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

import { Game } from "../src/index";
import { Room } from "../src/room";
import { createSimpleEmitter, ISimpleEventEmitter } from "../src/utils/SimpleEvent";
import { MoveDescription } from "../src/types";
import {
  buildSelectionResult, characterIdsBySpec, moveSetsWeather, CharacterSpec,
} from "./fixtures/rosterLockResult";
import { fixturePieceFiles } from "./fixtures/pieceFiles";
import { stubPieceFileFetch } from "./fixtures/fetchStub";

beforeAll(stubPieceFileFetch);
afterAll(() => vi.unstubAllGlobals());

const CHARACTER_SPECS: Array<CharacterSpec> = [
  { userId: "p1", pieceId: "blue", moveIds: ["basic", "rain"] },
  { userId: "p1", pieceId: "red", moveIds: ["strong", "weak"] },
  { userId: "p2", pieceId: "yellow", moveIds: ["basic", "snow"] },
  { userId: "p2", pieceId: "red", moveIds: ["weak", "strong"] },
];
const CHARACTER_MOVES = characterIdsBySpec(CHARACTER_SPECS);

type TestRoom = Room & {
  onUserLeave: ISimpleEventEmitter<[string]>,
  onRoomInvalid: ISimpleEventEmitter<[string]>,
};

function createLocalMesh(userIds: Array<string>): Record<string, TestRoom> {
  const emitters: Record<string, ISimpleEventEmitter<[string, string, any]>> = {};
  for(const userId of userIds) emitters[userId] = createSimpleEmitter();
  const rooms: Record<string, TestRoom> = {};
  for(const userId of userIds){
    rooms[userId] = {
      userIds,
      onAction: emitters[userId]!,
      onUserLeave: createSimpleEmitter(),
      onRoomInvalid: createSimpleEmitter(),
      broadcastAction(actionType, body){
        for(const otherId of userIds) emitters[otherId]!.emit(userId, actionType, body);
      },
    };
  }
  return rooms;
}

async function buildMovesForTurn(
  game: Game, ownerPlayer: string
): Promise<Array<Omit<MoveDescription, "player">>> {
  const { characters, turnCount } = game.gameState;
  const moves: Array<Omit<MoveDescription, "player">> = [];
  for(const character of Object.values(characters)){
    if(character.controllerPlayer !== ownerPlayer) continue;
    if(character.hp.current <= 0) continue;
    const enemy = Object.values(characters).find(
      (other) => other.ownerPlayer !== ownerPlayer && other.hp.current > 0
    );
    if(!enemy) continue;

    const moveIds = CHARACTER_MOVES[character.id]!;
    const moveId = moveIds[turnCount % moveIds.length]!;

    const config: Record<string, any> = { damage: { targets: [enemy.id] } };
    if(await moveSetsWeather(moveId)) config.weather = {};

    moves.push({ characterId: character.id, move: { id: moveId, config } });
  }
  return moves;
}

describe("Game class end-to-end over a simulated two-player room", () => {
  it("runs both players' Game instances, through real commit-reveal, to the same decisive outcome", async () => {
    const rooms = createLocalMesh(["p1", "p2"]);
    const selectionResult = buildSelectionResult(CHARACTER_SPECS, "beach");

    let gameP1: Game;
    let gameP2: Game;
    [gameP1, gameP2] = await Promise.all([
      Game.create(rooms.p1!, selectionResult, () => buildMovesForTurn(gameP1, "p1"), fixturePieceFiles),
      Game.create(rooms.p2!, selectionResult, () => buildMovesForTurn(gameP2, "p2"), fixturePieceFiles),
    ]);

    const [winnersP1, winnersP2] = await Promise.all([gameP1.gameLoop(), gameP2.gameLoop()]);

    expect(winnersP1.length).toBeGreaterThan(0);
    // Both clients only ever exchange moves (encrypted commit-reveal) and a shared random
    // seed — they should independently converge on the exact same resulting state.
    expect(winnersP1).toEqual(winnersP2);
    expect(gameP1.gameState.turnCount).toEqual(gameP2.gameState.turnCount);
    expect(gameP1.gameState.stage.weather).toEqual(gameP2.gameState.stage.weather);
    expect(
      Object.fromEntries(Object.entries(gameP1.gameState.characters).map(([id, c]) => [id, c.hp]))
    ).toEqual(
      Object.fromEntries(Object.entries(gameP2.gameState.characters).map(([id, c]) => [id, c.hp]))
    );
  });

  async function createPair(
    p1Moves: (game: Game) => Promise<Array<Omit<MoveDescription, "player">>>,
    p2Moves: (game: Game) => Promise<Array<Omit<MoveDescription, "player">>>,
  ){
    const rooms = createLocalMesh(["p1", "p2"]);
    const selectionResult = buildSelectionResult(CHARACTER_SPECS, "beach");
    let gameP1: Game;
    let gameP2: Game;
    [gameP1, gameP2] = await Promise.all([
      Game.create(rooms.p1!, selectionResult, () => p1Moves(gameP1), fixturePieceFiles),
      Game.create(rooms.p2!, selectionResult, () => p2Moves(gameP2), fixturePieceFiles),
    ]);
    return { rooms, gameP1, gameP2 };
  }

  it("makes the remaining player the winner when the other leaves on purpose", async () => {
    // p2 never submits a move, so the turn is stuck waiting on them when they leave.
    const { gameP1, gameP2 } = await createPair(
      (game) => buildMovesForTurn(game, "p1"),
      () => new Promise(() => {}),
    );
    const ends: Array<{ winners: Array<string>, reason: string }> = [];
    gameP1.onStateUpdate((name, payload) => {
      if(name === "gameEnd") ends.push({ winners: payload.winners, reason: payload.reason });
    });

    const loops = Promise.all([gameP1.gameLoop(), gameP2.gameLoop()]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    gameP2.leave("p2");

    const [winnersP1, winnersP2] = await loops;
    expect(winnersP1).toEqual(["p1"]);
    expect(winnersP2).toEqual(["p1"]);
    expect(gameP1.leftPlayers).toEqual(["p2"]);
    expect(gameP1.gameEndReason).toEqual("players-left");
    expect(ends).toEqual([{ winners: ["p1"], reason: "players-left" }]);
  });

  it("makes the remaining player the winner when the room reports a disconnect", async () => {
    const { rooms, gameP1 } = await createPair(
      (game) => buildMovesForTurn(game, "p1"),
      () => new Promise(() => {}),
    );
    const loop = gameP1.gameLoop();
    await new Promise((resolve) => setTimeout(resolve, 50));
    rooms.p1!.onUserLeave.emit("p2");

    expect(await loop).toEqual(["p1"]);
    expect(gameP1.gameEndReason).toEqual("players-left");
  });

  it("ignores a leave once the game is already over", async () => {
    const { rooms, gameP1, gameP2 } = await createPair(
      (game) => buildMovesForTurn(game, "p1"),
      (game) => buildMovesForTurn(game, "p2"),
    );
    const [winners] = await Promise.all([gameP1.gameLoop(), gameP2.gameLoop()]);
    rooms.p1!.onUserLeave.emit("p2");

    expect(gameP1.gameState.winners).toEqual(winners);
    expect(gameP1.gameEndReason).toEqual("knockout");
    expect(gameP1.leftPlayers).toEqual([]);
  });

  it("throws from the game loop when the room reports itself invalid", async () => {
    const { rooms, gameP1 } = await createPair(
      (game) => buildMovesForTurn(game, "p1"),
      () => new Promise(() => {}),
    );
    const loop = gameP1.gameLoop();
    await new Promise((resolve) => setTimeout(resolve, 50));
    rooms.p1!.onRoomInvalid.emit("relay lost");

    await expect(loop).rejects.toThrow("Room invalid: relay lost");
    expect(gameP1.gameEndReason).toBeNull();
  });

  it("fails Game.create when the room goes invalid during seed setup", async () => {
    const rooms = createLocalMesh(["p1", "p2"]);
    const selectionResult = buildSelectionResult(CHARACTER_SPECS, "beach");
    // p2 never creates a Game, so p1's seed handshake waits on them.
    const created = Game.create(rooms.p1!, selectionResult, () => new Promise(() => {}), fixturePieceFiles);
    await new Promise((resolve) => setTimeout(resolve, 200));
    rooms.p1!.onRoomInvalid.emit("relay lost");

    await expect(created).rejects.toThrow("Room invalid: relay lost");
  });
});
