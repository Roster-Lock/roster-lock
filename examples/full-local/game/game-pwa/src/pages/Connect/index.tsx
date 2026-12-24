import { FormEvent, useEffect, useState } from "react";
import { useNavigate, Link } from "react-router-dom";
import { getGameTokenInfo, HTTPError } from "@roster-lock/ts-client";
import { useGameSession } from "../../context/GameSessionContext";
import { describeError } from "../../utils/describeError";
import { ENGINE_NAME } from "@roster-lock/example-game-engine";
import { MatchAgentUrlFields } from "../../components/MatchAgentUrlFields";
import { GameTokenHelp } from "../../components/GameTokenHelp";

export function ConnectScreen() {
  const navigate = useNavigate();
  const { matchAgent, user, connected, connect, updateSettings } = useGameSession();

  const [url, setUrl] = useState(matchAgent.url);
  const [gameToken, setGameToken] = useState(matchAgent.gameToken);
  const [showGameToken, setShowGameToken] = useState(false);
  const [displayName, setDisplayName] = useState(user?.displayName ?? "");
  const [checking, setChecking] = useState(true);
  const [needsGameToken, setNeedsGameToken] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Re-validates whenever we land here without a confirmed connection - on
  // first load (checking a saved game token), and again after Settings saves
  // new values (updateSettings resets `connected` to force this).
  useEffect(() => {
    if (connected) {
      navigate("/roster", { replace: true });
      return;
    }
    let cancelled = false;
    (async () => {
      setChecking(true);
      setError(null);
      try {
        if (!matchAgent.gameToken) {
          setNeedsGameToken(true);
          return;
        }
        await checkGameToken(matchAgent.gameToken, matchAgent.url);
        if (cancelled) return;
        await connect(displayName || user?.displayName || "Player");
        navigate("/roster", { replace: true });
      } catch (err) {
        if (cancelled) return;
        setError(describeTokenError(err));
        setNeedsGameToken(true);
      } finally {
        if (!cancelled) setChecking(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setChecking(true);
    try {
      await checkGameToken(gameToken, url);
      updateSettings({ ...matchAgent, url, gameToken });
      await connect(displayName || "Player");
      navigate("/roster");
    } catch (err) {
      setError(describeTokenError(err));
      setChecking(false);
    }
  }

  if (checking) {
    return <p className="status">Checking saved connection...</p>;
  }

  if (!needsGameToken) {
    return null;
  }

  return (
    <div>
      <h1>Connect to Match Agent</h1>
      <p className="status">Point this at your match agent and enter a game token from it.</p>

      {error && <div className="banner">{error}</div>}

      <form onSubmit={handleSubmit}>
        <MatchAgentUrlFields
          url={url}
          onChange={(newUrl) => {
            setUrl(newUrl);
            // The banner is about the previous URL - the fields' own health
            // check reports on the new one.
            setError(null);
          }}
        />

        <label htmlFor="gameToken">Game Token</label>
        <div className="input-with-toggle">
          <input
            id="gameToken"
            type={showGameToken ? "text" : "password"}
            value={gameToken}
            onChange={(e) => setGameToken(e.target.value)}
            required
          />
          <button type="button" className="secondary" onClick={() => setShowGameToken((v) => !v)}>
            {showGameToken ? "Hide" : "Show"}
          </button>
        </div>
        <GameTokenHelp />

        <label htmlFor="displayName">Display Name</label>
        <input
          id="displayName"
          type="text"
          value={displayName}
          onChange={(e) => setDisplayName(e.target.value)}
          placeholder="Player"
        />

        <div className="actions">
          <button type="submit">Connect</button>
        </div>
      </form>

      <p className="status">
        <Link to="/settings">Wrong matchmaker / game coordinator?</Link>
      </p>
    </div>
  );
}

class WrongEngineError extends Error {}

// The match agent accepts any valid token here, but one made for another
// engine would fail later on every piece request - catch it up front.
async function checkGameToken(gameToken: string, url: string) {
  const info = await getGameTokenInfo(gameToken, url);
  if (info.engine !== ENGINE_NAME) {
    throw new WrongEngineError(
      `This game token is for engine "${info.engine}" - create one for engine "${ENGINE_NAME}" instead.`,
    );
  }
}

// 401/403 from the token check means the token itself is the problem (unknown,
// revoked, expired, or made for another website) - say so plainly.
function describeTokenError(err: unknown): string {
  if (err instanceof WrongEngineError) return err.message;
  if (err instanceof HTTPError && (err.response.status === 401 || err.response.status === 403)) {
    return `The match agent rejected this game token: ${describeError(err, "invalid token")}`;
  }
  return describeError(err, "Couldn't reach the match agent.");
}
