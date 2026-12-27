import { FormEvent, useCallback, useEffect, useState } from "react";
import { GameTokenInfo, CreateGameTokenResponse } from "@roster-lock/types";
import { useMatchAgent } from "../../context/MatchAgentContext";
import { listGameTokens, createGameToken, revokeGameToken, listRosterLocks } from "../../api/matchAgent";
import { userAgentLabel } from "../../utils/userAgent";

const HOUR = 60 * 60 * 1000;
const EXPIRY_OPTIONS: Array<{ label: string, ms: number | null }> = [
  { label: "Never", ms: null },
  { label: "1 hour", ms: HOUR },
  { label: "1 day", ms: 24 * HOUR },
  { label: "7 days", ms: 7 * 24 * HOUR },
  { label: "30 days", ms: 30 * 24 * HOUR },
];

// Same rule the server applies: scheme + host (+ port), no path or slash.
function originProblem(value: string): string | null {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) return "The website must start with http:// or https://";
    if (url.origin !== value) return `Use just the site, e.g. ${url.origin}`;
    return null;
  } catch {
    return "That doesn't look like a website address, e.g. https://game.example.com";
  }
}

function formatTime(ms: number | null, fallback: string): string {
  return ms === null ? fallback : new Date(ms).toLocaleString();
}

// Games reach match-agent with a game token, never the auth code: a token
// only reaches downloads/piece files, for one engine. The player creates one
// here and pastes it into the game.
export function GameTokensPage() {
  const { settings } = useMatchAgent();
  const [tokens, setTokens] = useState<Array<GameTokenInfo>>([]);
  const [engines, setEngines] = useState<Array<string>>([]);
  const [error, setError] = useState<string | null>(null);

  const [name, setName] = useState("");
  const [engine, setEngine] = useState("");
  const [origin, setOrigin] = useState("");
  const [expiryIndex, setExpiryIndex] = useState(0);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<CreateGameTokenResponse | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);

  const refresh = useCallback(() => {
    listGameTokens(settings.url, settings.authCode)
      .then(setTokens)
      .catch((e) => setError(e.message));
  }, [settings]);

  useEffect(refresh, [refresh]);

  // Suggestions only - engines named by the roster locks on this machine.
  useEffect(() => {
    listRosterLocks(settings.url, settings.authCode)
      .then(({ files }) => {
        const names = new Set<string>();
        for (const file of files) if (file.status === "valid") names.add(file.engine.name);
        setEngines([...names].sort());
      })
      .catch(() => setEngines([]));
  }, [settings]);

  const trimmedOrigin = origin.trim();
  const originError = trimmedOrigin ? originProblem(trimmedOrigin) : null;
  const canCreate = name.trim() !== "" && engine.trim() !== "" && !originError && !creating;

  async function onCreate(e: FormEvent) {
    e.preventDefault();
    if (!canCreate) return;
    setCreating(true);
    setError(null);
    try {
      const expiryMs = EXPIRY_OPTIONS[expiryIndex].ms;
      const result = await createGameToken(settings.url, settings.authCode, {
        name: name.trim(),
        engine: engine.trim(),
        origin: trimmedOrigin || null,
        expiresAt: expiryMs === null ? null : Date.now() + expiryMs,
      });
      setCreated(result);
      setCopied(false);
      setName("");
      setOrigin("");
      setExpiryIndex(0);
      refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setCreating(false);
    }
  }

  async function onCopy() {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(created.token);
      setCopied(true);
    } catch {
      setError("Couldn't copy - select the token and copy it by hand.");
    }
  }

  async function onRevoke(id: string) {
    setConfirmRevoke(null);
    try {
      await revokeGameToken(settings.url, settings.authCode, id);
      if (created?.info.id === id) setCreated(null);
      refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  const now = Date.now();

  return (
    <div className="page">
      <h1>Game Tokens</h1>
      <p>
        Games use a game token to download pieces and read their files - never your auth code. A token only works
        for one engine. Create one here and paste it into the game.
      </p>
      {error && <p className="error">{error}</p>}

      {created ? (
        <section className="game-token-created">
          <h2>Token for {created.info.name}</h2>
          <p>Copy it now - it won't be shown again.</p>
          <code className="game-token-value">{created.token}</code>
          <div className="game-token-actions">
            <button type="button" onClick={onCopy}>{copied ? "Copied" : "Copy token"}</button>
            <button type="button" onClick={() => setCreated(null)}>Done</button>
          </div>
        </section>
      ) : (
        <form onSubmit={onCreate}>
          <h2>New token</h2>
          <label>
            Name
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Which game is this for?" />
          </label>
          <label>
            Engine
            <input value={engine} onChange={(e) => setEngine(e.target.value)} list="game-token-engines" />
            <datalist id="game-token-engines">
              {engines.map((engineName) => <option key={engineName} value={engineName} />)}
            </datalist>
          </label>
          <label>
            Website (optional)
            <input
              value={origin}
              onChange={(e) => setOrigin(e.target.value)}
              placeholder="https://game.example.com"
            />
            <span className="game-token-hint">
              {trimmedOrigin
                ? "Only this website can use the token."
                : "Leave empty for a game you run on this computer - websites won't be able to use the token."}
            </span>
            {originError && <span className="error">{originError}</span>}
          </label>
          <label>
            Expires
            <select value={expiryIndex} onChange={(e) => setExpiryIndex(Number(e.target.value))}>
              {EXPIRY_OPTIONS.map((option, index) => <option key={option.label} value={index}>{option.label}</option>)}
            </select>
          </label>
          <button type="submit" disabled={!canCreate}>{creating ? "Creating..." : "Create token"}</button>
        </form>
      )}

      <h2>Tokens</h2>
      {tokens.length === 0 ? (
        <p>No game tokens yet.</p>
      ) : (
        <table className="game-token-table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Engine</th>
              <th>Website</th>
              <th>Expires</th>
              <th>Last used</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {tokens.map((token) => {
              const expired = token.expiresAt !== null && token.expiresAt <= now;
              return (
                <tr key={token.id}>
                  <td>{token.name}</td>
                  <td>{token.engine}</td>
                  <td>{token.origin ?? "This computer only"}</td>
                  <td className={expired ? "error" : undefined}>
                    {expired ? "Expired" : formatTime(token.expiresAt, "Never")}
                  </td>
                  <td>
                    {formatTime(token.lastUsedAt, "Never")}
                    {token.lastUserAgent && (
                      <div className="game-token-hint" title={token.lastUserAgent}>
                        {userAgentLabel(token.lastUserAgent)}
                      </div>
                    )}
                  </td>
                  <td>
                    {confirmRevoke === token.id ? (
                      <div className="game-token-actions">
                        <button type="button" onClick={() => onRevoke(token.id)}>Confirm revoke</button>
                        <button type="button" onClick={() => setConfirmRevoke(null)}>Cancel</button>
                      </div>
                    ) : (
                      <button type="button" onClick={() => setConfirmRevoke(token.id)}>Revoke</button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
