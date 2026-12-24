import { FormEvent, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useGameSession } from "../../context/GameSessionContext";
import { MatchAgentUrlFields } from "../../components/MatchAgentUrlFields";

export function SettingsScreen() {
  const navigate = useNavigate();
  const { matchAgent, updateSettings } = useGameSession();

  const [url, setUrl] = useState(matchAgent.url);
  const [gameToken, setGameToken] = useState(matchAgent.gameToken);
  const [showGameToken, setShowGameToken] = useState(false);
  const [matchmakerUrl, setMatchmakerUrl] = useState(matchAgent.matchmakerUrl);
  const [gameCoordinatorUrl, setGameCoordinatorUrl] = useState(matchAgent.gameCoordinatorUrl);

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    updateSettings({ url, gameToken, matchmakerUrl, gameCoordinatorUrl });
    navigate("/connect");
  }

  return (
    <div>
      <h1>Connection Settings</h1>
      <p className="status">
        These default to a locally-running full-local example stack - change them if yours is somewhere else.
      </p>

      <form onSubmit={handleSubmit}>
        <MatchAgentUrlFields url={url} onChange={setUrl} />

        <label htmlFor="gameToken">Game Token</label>
        <div className="input-with-toggle">
          <input
            id="gameToken"
            type={showGameToken ? "text" : "password"}
            value={gameToken}
            onChange={(e) => setGameToken(e.target.value)}
          />
          <button type="button" className="secondary" onClick={() => setShowGameToken((v) => !v)}>
            {showGameToken ? "Hide" : "Show"}
          </button>
        </div>
        <p className="status">
          Create one on your match agent's Game Tokens page, for engine "full-local-battle" and website{" "}
          {window.location.origin}. It only lets this site download and read that engine's pieces.
        </p>

        <label htmlFor="matchmakerUrl">Matchmaker URL</label>
        <input
          id="matchmakerUrl"
          type="text"
          value={matchmakerUrl}
          onChange={(e) => setMatchmakerUrl(e.target.value)}
          required
        />

        <label htmlFor="gameCoordinatorUrl">Game Coordinator URL</label>
        <input
          id="gameCoordinatorUrl"
          type="text"
          value={gameCoordinatorUrl}
          onChange={(e) => setGameCoordinatorUrl(e.target.value)}
          required
        />

        <div className="actions">
          <button type="submit">Save</button>
        </div>
      </form>
    </div>
  );
}
