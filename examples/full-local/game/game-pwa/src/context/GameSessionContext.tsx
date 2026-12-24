import { createContext, useContext, useRef, useState, ReactNode } from "react";
import {
  RosterLockV1Config,
  RosterLockV1SyncDLResult,
  UserSelection,
} from "@roster-lock/types";
import { generateKeyPair, UserKeyPair } from "@roster-lock/ts-client";

export type MatchAgentConnection = {
  url: string;
  // A game token from match-agent's Game Tokens page (engine = game-engine's
  // ENGINE_NAME, website = this PWA's origin) - never the auth code.
  gameToken: string;
  // The matchmaking and game-coordinator services are separate from the match
  // agent (game-headless reads them from distinct PUBLIC_MATCHMAKER_URL /
  // GAME_SERVER env vars) - kept alongside the match agent fields here since
  // there's nowhere else for a browser session to get them from.
  matchmakerUrl: string;
  // Base http(s) URL of the game coordinator; webrtc-room.ts derives the
  // ws(s)://.../signaling URL from it, matching how game-headless turns
  // GAME_SERVER's http(s) base into a ws(s) URL.
  gameCoordinatorUrl: string;
};

export const DEFAULT_MATCH_AGENT_PORT = 58732;

export function matchAgentUrlForPort(port: number | string): string {
  return `http://localhost:${port}`;
}

// The match agent's URL, from (first match wins):
//   VITE_MATCH_AGENT_URL / VITE_MATCH_AGENT_PORT at dev/build time, else
//   the match agent's own default --port.
// `listen --temp` picks a random free port, so this has to be configurable.
function defaultMatchAgentUrl(): string {
  const env = import.meta.env;
  if (env.VITE_MATCH_AGENT_URL) return env.VITE_MATCH_AGENT_URL;
  return matchAgentUrlForPort(env.VITE_MATCH_AGENT_PORT || DEFAULT_MATCH_AGENT_PORT);
}

// Matches the full-local example's docker-compose ports (see
// examples/full-local/services/env-vars/internal-urls.env). Good defaults
// for the common case of running this PWA against a locally-running
// full-local stack - the Settings screen lets them be overridden for
// anything else.
export const DEFAULT_MATCH_AGENT_CONNECTION: MatchAgentConnection = {
  url: defaultMatchAgentUrl(),
  gameToken: "",
  matchmakerUrl: "http://localhost:7344",
  gameCoordinatorUrl: "http://localhost:7345",
};

// `?matchAgentUrl=<url>` or `?matchAgentPort=<port>` on the page URL beats
// both the saved settings and the defaults, so a link (or a script that just
// started a `--temp` match agent) can point the PWA at the right agent.
// The query params are stripped once read, so a reload falls back to what got
// saved instead of re-applying them.
function matchAgentUrlFromQuery(): string | null {
  const params = new URLSearchParams(window.location.search);
  const url = params.get("matchAgentUrl");
  const port = params.get("matchAgentPort");
  if (!url && !port) return null;
  params.delete("matchAgentUrl");
  params.delete("matchAgentPort");
  const search = params.toString();
  window.history.replaceState(
    window.history.state,
    "",
    window.location.pathname + (search ? `?${search}` : "") + window.location.hash,
  );
  if (url) return url;
  const portNumber = Number(port);
  if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
    console.warn(`Ignoring invalid matchAgentPort: ${port}`);
    return null;
  }
  return matchAgentUrlForPort(portNumber);
}

export type CurrentUser = {
  machineId: string;
  displayName: string;
  keys: UserKeyPair;
};

export type MatchInfo = { roomId: string; url: string };

export type RoomUser = { machineId: string; publicKey: string; displayName: string; playerCount: number };

export type GameSummary = { winners: Array<string>; turnCount: number };

const STORAGE_KEY = "match-lock:game-pwa:session";

type PersistedState = {
  matchAgent: MatchAgentConnection | null;
  user: CurrentUser | null;
};

function loadPersisted(): PersistedState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { matchAgent: null, user: null };
    const parsed = JSON.parse(raw) as PersistedState;
    if (!parsed.matchAgent) return parsed;
    // Older saves held the match agent's auth code instead of a game token -
    // drop it rather than send it anywhere.
    const { authCode: _dropped, ...matchAgent } = parsed.matchAgent as MatchAgentConnection & { authCode?: string };
    return { ...parsed, matchAgent: { ...matchAgent, gameToken: matchAgent.gameToken ?? "" } };
  } catch {
    return { matchAgent: null, user: null };
  }
}

// Applied once at module load - the provider body reruns on every render
// (and twice under StrictMode), so re-applying there would keep overwriting
// whatever Settings saves afterwards.
function applyQueryOverride() {
  const url = matchAgentUrlFromQuery();
  if (!url) return;
  const persisted = loadPersisted();
  const base = persisted.matchAgent ?? DEFAULT_MATCH_AGENT_CONNECTION;
  try {
    savePersisted({ ...persisted, matchAgent: { ...base, url } });
  } catch (err) {
    console.warn("Couldn't save the match agent URL from the query string:", err);
  }
}

function savePersisted(state: PersistedState) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

applyQueryOverride();

type GameSessionContextType = {
  matchAgent: MatchAgentConnection;
  // True only once the current matchAgent settings have been checked against
  // the match agent's /v1/game-token/self this session - deliberately not
  // persisted, so a revoked/expired token always gets re-checked on load
  // instead of trusting whatever was saved last time.
  connected: boolean;
  user: CurrentUser | null;
  rosterConfig: RosterLockV1Config | null;
  selection: UserSelection | null;
  match: MatchInfo | null;
  downloadResult: RosterLockV1SyncDLResult | null;
  users: Array<RoomUser> | null;
  gameSummary: GameSummary | null;

  // Persists connection settings (URLs + game token) without asserting
  // they've been validated - use `connect` once getGameTokenInfo succeeds.
  updateSettings: (settings: MatchAgentConnection) => void;
  connect: (displayName: string) => Promise<void>;
  setRosterConfig: (config: RosterLockV1Config) => void;
  setSelection: (selection: UserSelection) => void;
  setMatch: (match: MatchInfo) => void;
  setDownloadResult: (result: RosterLockV1SyncDLResult, users: Array<RoomUser>) => void;
  finishGame: (summary: GameSummary) => void;
};

const GameSessionContext = createContext<GameSessionContextType | undefined>(undefined);

export function GameSessionProvider({ children }: { children: ReactNode }) {
  const persisted = loadPersisted();

  const [matchAgent, setMatchAgentState] = useState<MatchAgentConnection>(
    persisted.matchAgent ?? DEFAULT_MATCH_AGENT_CONNECTION,
  );
  const [connected, setConnected] = useState(false);
  const [user, setUserState] = useState<CurrentUser | null>(persisted.user);
  // updateSettings() and connect() can both be called back-to-back within the
  // same handler (see ConnectScreen), before either state update has caused a
  // re-render - so a savePersisted() reading `matchAgent`/`user` straight out
  // of this closure would write stale values. These refs always hold the
  // latest value instead.
  const matchAgentRef = useRef(matchAgent);
  const userRef = useRef(user);
  const [rosterConfig, setRosterConfigState] = useState<RosterLockV1Config | null>(null);
  const [selection, setSelectionState] = useState<UserSelection | null>(null);
  const [match, setMatchState] = useState<MatchInfo | null>(null);
  const [downloadResult, setDownloadResultState] = useState<RosterLockV1SyncDLResult | null>(null);
  const [users, setUsersState] = useState<Array<RoomUser> | null>(null);
  const [gameSummary, setGameSummaryState] = useState<GameSummary | null>(null);

  function updateSettings(settings: MatchAgentConnection) {
    matchAgentRef.current = settings;
    setMatchAgentState(settings);
    setConnected(false);
    savePersisted({ matchAgent: settings, user: userRef.current });
  }

  async function connect(displayName: string) {
    const existingUser = userRef.current ?? {
      machineId: crypto.randomUUID(),
      displayName,
      keys: await generateKeyPair(),
    };
    userRef.current = existingUser;
    setUserState(existingUser);
    setConnected(true);
    savePersisted({ matchAgent: matchAgentRef.current, user: existingUser });
  }

  function setRosterConfig(config: RosterLockV1Config) {
    setRosterConfigState(config);
  }

  function setSelection(newSelection: UserSelection) {
    setSelectionState(newSelection);
  }

  function setMatch(newMatch: MatchInfo) {
    setMatchState(newMatch);
  }

  function setDownloadResult(result: RosterLockV1SyncDLResult, newUsers: Array<RoomUser>) {
    setDownloadResultState(result);
    setUsersState(newUsers);
  }

  function finishGame(summary: GameSummary) {
    setGameSummaryState(summary);
    setSelectionState(null);
    setMatchState(null);
    setDownloadResultState(null);
    setUsersState(null);
  }

  return (
    <GameSessionContext.Provider
      value={{
        matchAgent,
        connected,
        user,
        rosterConfig,
        selection,
        match,
        downloadResult,
        users,
        gameSummary,
        updateSettings,
        connect,
        setRosterConfig,
        setSelection,
        setMatch,
        setDownloadResult,
        finishGame,
      }}
    >
      {children}
    </GameSessionContext.Provider>
  );
}

export function useGameSession() {
  const context = useContext(GameSessionContext);
  if (!context) throw new Error("useGameSession must be used within GameSessionProvider");
  return context;
}
