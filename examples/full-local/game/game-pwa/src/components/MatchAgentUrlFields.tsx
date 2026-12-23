import { DEFAULT_MATCH_AGENT_PORT } from "../context/GameSessionContext";
import { MatchAgentHealth, useMatchAgentHealth } from "../hooks/useMatchAgentHealth";

function MatchAgentHealthStatus({ health }: { health: MatchAgentHealth }) {
  switch (health.state) {
    case "checking":
      return <p className="status">Looking for a match agent...</p>;
    case "found":
      return <p className="status success">Match agent found.</p>;
    case "invalid-url":
      return <p className="status error">That isn't a valid URL.</p>;
    case "not-a-match-agent":
      return <p className="status error">Something is running there, but it isn't a match agent.</p>;
    case "unreachable":
      return <p className="status error">No match agent is answering there - is <code>match-agent listen</code> running?</p>;
  }
}

// The port shown for a URL - the explicit one, or "" when the URL has none
// (or doesn't parse yet while being typed).
function portOf(url: string): string {
  try {
    return new URL(url).port;
  } catch {
    return "";
  }
}

// Rewrites just the port of `url`, leaving host/protocol alone. Falls back
// to localhost when the current URL doesn't parse.
function withPort(url: string, port: string): string {
  try {
    const parsed = new URL(url);
    parsed.port = port;
    return parsed.origin;
  } catch {
    return `http://localhost:${port}`;
  }
}

// Port + URL inputs (kept in sync) with a live "is a match agent answering
// there?" check underneath. Shared by the Connect and Settings screens.
export function MatchAgentUrlFields({ url, onChange }: { url: string; onChange: (url: string) => void }) {
  const health = useMatchAgentHealth(url);
  return (
    <>
      <label htmlFor="port">Match Agent Port</label>
      <input
        id="port"
        type="number"
        min={1}
        max={65535}
        placeholder={String(DEFAULT_MATCH_AGENT_PORT)}
        value={portOf(url)}
        onChange={(e) => onChange(withPort(url, e.target.value))}
      />
      <p className="status">
        The port <code>match-agent listen</code> printed - it's random when started with <code>--temp</code>.
      </p>

      <label htmlFor="url">Match Agent URL</label>
      <input id="url" type="text" value={url} onChange={(e) => onChange(e.target.value)} required />
      <MatchAgentHealthStatus health={health} />
    </>
  );
}
