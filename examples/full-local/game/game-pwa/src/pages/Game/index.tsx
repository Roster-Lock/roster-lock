import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Game, GameState, MoveDescription } from "@roster-lock/example-game-engine";
import { GameSummary, useGameSession } from "../../context/GameSessionContext";
import { prepareWebRTCRoom, PeerRoom } from "../../game/webrtc-room";
import { toGameRoom } from "../../game/room-adapter";
import { describeError } from "../../utils/describeError";
import { Battlefield } from "./Battlefield";
import { MoveForm } from "./MoveForm";

type MoveResolver = (moves: Array<Omit<MoveDescription, "player">>) => void;

export function GameScreen() {
  const navigate = useNavigate();
  const { user, match, users, downloadResult, rosterConfig, matchAgent, finishGame } = useGameSession();

  const [error, setError] = useState<string | null>(null);
  const [gameState, setGameState] = useState<GameState | null>(null);
  const [log, setLog] = useState<Array<string>>([]);
  const [waitingGame, setWaitingGame] = useState<Game | null>(null);
  // Set when the opponent left: the match is over and we won, so stay on this
  // screen long enough to say so instead of jumping straight back to select.
  const [opponentLeftResult, setOpponentLeftResult] = useState<GameSummary | null>(null);

  const started = useRef(false);
  const moveResolverRef = useRef<MoveResolver | null>(null);
  const gameRef = useRef<Game | null>(null);
  const unmountedRef = useRef(false);

  // Navigating away mid-match counts as leaving it, so the opponent wins
  // instead of waiting on us forever. Under StrictMode's mount/unmount/mount
  // check the game doesn't exist yet, so this does nothing there.
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      if (gameRef.current && user) gameRef.current.leave(user.keys.publicKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (started.current) return;
    if (!user || !match || !users || !downloadResult || !rosterConfig) return;
    started.current = true;

    let room: PeerRoom | null = null;
    const localPlayer = user.keys.publicKey;
    // Closing the tab: tell the opponent now. The data channel closing would
    // tell them too, but this is quicker and also covers a reload.
    const onPageHide = () => gameRef.current?.leave(localPlayer);

    function requestMoves(game: Game): Promise<Array<Omit<MoveDescription, "player">>> {
      setWaitingGame(game);
      return new Promise((resolve) => {
        moveResolverRef.current = (moves) => {
          setWaitingGame(null);
          moveResolverRef.current = null;
          resolve(moves);
        };
      });
    }

    (async () => {
      try {
        room = await prepareWebRTCRoom(match, users, user, matchAgent.gameCoordinatorUrl);
        const gameRoom = toGameRoom(room);

        // moveRequest closes over `game`, which is only assigned once
        // Game.create resolves - safe because moveRequest is never invoked
        // until gameLoop() runs, strictly after that assignment.
        let game: Game;
        game = await Game.create(gameRoom, downloadResult, () => requestMoves(game), {
          rosterConfig,
          matchAgentAuth: matchAgent.authCode,
          matchAgentUrl: matchAgent.url,
        });

        gameRef.current = game;
        window.addEventListener("pagehide", onPageHide);

        game.onStateUpdate((name, payload) => {
          setGameState({ ...payload.state });
          if (name === "turnBegin") {
            setLog((prev) => [...prev, `Turn ${payload.state.turnCount + 1} begins.`]);
          } else if (name === "turnEnd") {
            setLog((prev) => [...prev, `Turn ${payload.state.turnCount + 1} ends.`]);
          } else if (name === "playerLeft") {
            if (payload.player !== localPlayer) {
              setLog((prev) => [...prev, "Your opponent left the match."]);
            }
          } else if (name === "gameEnd") {
            // A move request still open when the opponent left will never be
            // used.
            moveResolverRef.current = null;
            setWaitingGame(null);
            setLog((prev) => [...prev, `Game over! Winners: ${payload.winners.join(", ")}`]);
          }
        });

        const winners = await game.gameLoop();
        const summary = { winners, turnCount: game.gameState.turnCount };
        if (unmountedRef.current) {
          // We left by navigating away; record the result without pulling the
          // user back from wherever they went.
          finishGame(summary);
          return;
        }
        const opponentLeft = game.gameEndReason === "players-left"
          && !game.leftPlayers.includes(localPlayer);
        if (opponentLeft) {
          setOpponentLeftResult(summary);
          return;
        }
        finishGame(summary);
        navigate("/select");
      } catch (err) {
        setError(describeError(err, "Something went wrong during the match."));
      } finally {
        window.removeEventListener("pagehide", onPageHide);
        room?.close();
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    })();
  }, [user, match, users, downloadResult, rosterConfig, matchAgent, finishGame, navigate]);

  if (error) return <div className="banner">{error}</div>;
  if (opponentLeftResult) {
    return (
      <div>
        <h1>You win!</h1>
        <p className="status">Your opponent left the match.</p>
        <button
          type="button"
          onClick={() => {
            finishGame(opponentLeftResult);
            navigate("/select");
          }}
        >
          Back to select
        </button>
      </div>
    );
  }
  if (!gameState || !rosterConfig || !downloadResult || !user) {
    return <p className="status">Connecting to your opponent...</p>;
  }

  return (
    <div>
      <h1>Match Lock</h1>
      <p className="status">Turn {gameState.turnCount + 1}</p>
      <button type="button" onClick={() => gameRef.current?.leave(user.keys.publicKey)}>
        Leave match
      </button>

      <Battlefield
        gameState={gameState}
        rosterConfig={rosterConfig}
        downloadResult={downloadResult}
        localPlayer={user.keys.publicKey}
      />

      {waitingGame && user && (
        <MoveForm
          game={waitingGame}
          localPlayer={user.keys.publicKey}
          rosterConfig={rosterConfig}
          onSubmit={(moves) => moveResolverRef.current?.(moves)}
        />
      )}

      <div className="info-row" style={{ maxHeight: 160, overflowY: "auto" }}>
        {log.map((entry, i) => (
          <div key={i}>{entry}</div>
        ))}
      </div>
    </div>
  );
}
