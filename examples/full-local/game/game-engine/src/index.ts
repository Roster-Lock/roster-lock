import { RosterLockV1SyncDLResult } from "@roster-lock/types";
import { createSimpleEmitter } from "./utils/SimpleEvent";

import { Room } from "./room";
import { GameState, MoveDescription, TurnState, ModifierState } from "./types";

// Public surface for consumers (UI, headless runners) that build a Room adapter
// and a moveRequest callback around this class.
export type { Room } from "./room";
export type { MoveDescription, GameState } from "./types";
export type { PieceFilesConfig } from "./game/assets/loadPieceFile";
export { ENGINE_NAME } from "./engine-name";

import { prepareGlobalRandom } from "./game/prepare-random";
import { buildGameFromSelection } from "./game/build-game";
import { PieceFilesConfig } from "./game/assets/loadPieceFile";
import { MoveSharer } from "./game/MoveSharer";
import { prepareTurn } from "./game/prepare-turn";
import { runTurn } from "./game/run-turn";
import { createRandom, Random } from "./utils/Random";

type GameStates = (
  | ["waitingForMoves", { state: GameState }]
  | ["turnBegin", { state: GameState, turnState: TurnState }]
  | ["runningTurnPoint", {
    speed: number, state: GameState, moves: TurnState["speedPoints"][number]["moves"], modifiers: ModifierState,
  }]
  | ["turnEnd", { state: GameState }]
  | ["gameEnd", { state: GameState, winners: Array<string>, reason: GameEndReason, leftPlayers: Array<string> }]
  | ["playerLeft", { state: GameState, player: string }]
);

// "knockout": a turn resolved with a winner. "players-left": everyone else left
// the room, so whoever is still here wins.
export type GameEndReason = "knockout" | "players-left";

// Broadcast by a player who leaves on purpose (Game.leave), so peers see it right
// away instead of waiting for the transport to notice the disconnect.
const PLAYER_LEFT_ACTION = "player-left";


export class Game {
  public onStateUpdate = createSimpleEmitter<GameStates>()

  // Public so game clients (UI, headless runners) can read live state directly,
  // not just through onStateUpdate.
  public readonly gameState: GameState;
  // Owned per-Game rather than a process-wide singleton, so two Game instances in the
  // same process (e.g. simulating two peers in a test) never draw from each other's sequence.
  private readonly random: Random = createRandom();
  // The combined commit-reveal seed record every peer converges on - exposed so callers
  // can sanity-check that independent peers actually ended up with the same seed.
  public randomSeed: Record<string, string> = {};

  private moveSharer: MoveSharer;

  // Players who left the room, in the order they left.
  public readonly leftPlayers: Array<string> = [];
  private endReason: GameEndReason | null = null;
  private ended = Promise.withResolvers<void>();
  // Rejects when the Room reports itself invalid; raced alongside `ended`.
  private invalid = Promise.withResolvers<never>();
  private invalidError: Error | null = null;
  // Resolves on either of the above, to tear down in-flight handshakes.
  private stopped = Promise.withResolvers<void>();
  private unsubscribers: Array<()=>void> = [];

  // Building gameState off a RosterLockV1SyncDLResult means reading piece files off disk,
  // which is async — so construction goes through the static `create` below instead of a
  // plain constructor.
  static async create(
    room: Room,
    selectionDownloadResult: RosterLockV1SyncDLResult,
    moveRequest: ()=>Promise<Array<Omit<MoveDescription, "player">>>,
    pieceFiles: PieceFilesConfig,
  ): Promise<Game> {
    const { gameState } = await buildGameFromSelection(selectionDownloadResult, pieceFiles);
    const game = new Game(room, gameState, moveRequest);
    // A player can leave while the seed commit-reveal is still running, which would
    // otherwise wait forever on them. gameLoop() sees the leave and ends right away.
    const seed = await game.untilEnded(
      prepareGlobalRandom(room, game.random, game.stopped.promise)
    );
    if(seed) game.randomSeed = seed;
    return game;
  }

  private constructor(
    private room: Room,
    gameState: GameState,
    private moveRequest: ()=>Promise<Array<Omit<MoveDescription, "player">>>
  ){
    this.gameState = gameState;

    for(const character of Object.values(this.gameState.characters)){
      if(!this.gameState.players[character.ownerPlayer]){
        throw new Error(`Player ${character.ownerPlayer} not found`);
      }
    }
    const players = Object.values(this.gameState.players);
    if(new Set(players.map(p=>p.id)).size !== players.length){
      throw new Error(`Duplicate player ids`);
    }
    if(players.length !== this.room.userIds.length){
      throw new Error(`Player count does not match room user count`);
    }
    for(const player of players){
      if(!this.room.userIds.includes(player.id)){
        throw new Error(`Player ${player.id} not found in room`);
      }
    }

    this.moveSharer = new MoveSharer(
      this.room, this.moveRequest
    );

    this.unsubscribers.push(this.room.onAction.onReturnOff((userId, actionType)=>{
      if(actionType === PLAYER_LEFT_ACTION) this.handlePlayerLeft(userId);
    }));
    if(this.room.onUserLeave){
      this.unsubscribers.push(this.room.onUserLeave.onReturnOff((userId)=>{
        this.handlePlayerLeft(userId);
      }));
    }
    if(this.room.onRoomInvalid){
      this.unsubscribers.push(this.room.onRoomInvalid.onReturnOff((reason)=>{
        this.handleRoomInvalid(reason);
      }));
    }
    // Only ever observed through a race; never unhandled on its own.
    this.invalid.promise.catch(()=>{});
  }

  private handleRoomInvalid(reason: string){
    if(this.endReason || this.invalidError) return;
    this.invalidError = new Error(`Room invalid: ${reason}`);
    this.invalid.reject(this.invalidError);
    this.stopped.resolve();
  }

  // Leave the match on purpose (forfeit). Tells the other players first so they
  // win straight away, then ends this game too: gameLoop() resolves with the
  // remaining players as winners. The Room doesn't know which user is us, so the
  // caller passes its own id.
  leave(selfId: string){
    if(this.endReason) return;
    this.room.broadcastAction(PLAYER_LEFT_ACTION, true);
    this.handlePlayerLeft(selfId);
  }

  private handlePlayerLeft(userId: string){
    if(this.endReason) return;
    if(!this.gameState.players[userId]) return;
    if(this.leftPlayers.includes(userId)) return;
    this.leftPlayers.push(userId);
    this.onStateUpdate.emit("playerLeft", { state: this.gameState, player: userId });

    const remaining = Object.keys(this.gameState.players)
      .filter((id)=>!this.leftPlayers.includes(id));
    // With more than one player still here the match could carry on, but the
    // commit-reveal handshake expects every original player, so it would stall.
    // End it once any player leaves: whoever is still here wins.
    this.gameState.winners = remaining;
    this.endReason = "players-left";
    this.ended.resolve();
    this.stopped.resolve();
  }

  // Resolves with the promise's value, or undefined if the game ended first.
  // Rejects if the room became invalid first.
  private async untilEnded<T>(promise: Promise<T>): Promise<T | undefined>{
    // The losing promise may still reject later (e.g. a handler destroyed below);
    // that's expected, not an unhandled error.
    promise.catch(()=>{});
    return Promise.race([
      promise, this.ended.promise.then(()=>undefined), this.invalid.promise,
    ]);
  }

  private finish(winners: Array<string>, reason: GameEndReason){
    this.endReason = reason;
    for(const off of this.unsubscribers) off();
    this.unsubscribers = [];
    this.moveSharer.destroy();
    this.onStateUpdate.emit("gameEnd", {
      state: this.gameState, winners, reason, leftPlayers: [...this.leftPlayers],
    });
    return winners;
  }

  get gameEndReason(){
    return this.endReason;
  }

  async gameLoop(){
    try {
      this.gameState.turnCount = 0;
      while(true){
        if(this.invalidError) throw this.invalidError;
        if(this.endReason === "players-left"){
          return this.finish(this.gameState.winners ?? [], "players-left");
        }
        this.onStateUpdate.emit("waitingForMoves", { state: this.gameState });
        const rawMoves = await this.untilEnded(this.moveSharer.waitForValues());
        // A leave (or the room going invalid) can land between the moves
        // resolving and this line running; the loop top handles both.
        if(!rawMoves || this.endReason || this.invalidError) continue;
        const turnState = prepareTurn(this.gameState, rawMoves, this.random);
        this.onStateUpdate.emit("turnBegin", { state: this.gameState, turnState });
        for(const { point, moves, modifiers } of runTurn(this.gameState, turnState, this.random)){
          this.onStateUpdate.emit(
            "runningTurnPoint", { speed: point, state: this.gameState, moves, modifiers }
          );
        }
        if(this.gameState.winners){
          return this.finish(this.gameState.winners, "knockout");
        }
        this.onStateUpdate.emit("turnEnd", { state: this.gameState });
        this.gameState.turnCount++;
      }
    }catch(e){
      console.error("Game failed:", e);
      for(const off of this.unsubscribers) off();
      this.unsubscribers = [];
      this.moveSharer.destroy();
      this.room.broadcastAction("error", (e as Error).message);
      throw e;
    }
  }
}
