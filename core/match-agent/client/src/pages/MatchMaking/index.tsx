import { ChangeEvent, ReactNode, useEffect, useRef, useState } from "react";
import { useMatchAgent } from "../../context/MatchAgentContext";
import { useIdentity } from "../../context/IdentityContext";
import { useJoinSettings } from "../../context/JoinSettingsContext";
import { useHostBridge } from "../../bridge/hostBridge";
import { Lightbox } from "../../components/Lightbox";
import { InstallGameLauncherLightbox } from "../../components/InstallGameLauncherLightbox";
import { SelectionBoard } from "../../components/Selection";
import { MatchRunBar, MatchRunPanel } from "../../components/MatchRunPanel";
import { MatchSession, useMatchRun } from "../../hooks/useMatchRun";
import { GameProcessList } from "../../components/GameProcessList";
import { useGlobalNav } from "../../context/GlobalNavContext";

const STORAGE_KEY = "match-agent-client:matchmaker-url";
const SAVED_STORAGE_KEY = "match-agent-client:saved-matchmaker-urls";

type SavedMatchmaker = { title: string, url: string };

// The page's own lightboxes - at most one open at a time. The bridge's
// pendingLightbox (install / selection) is separate since it carries a
// pending promise, and takes priority over these while it's up.
type PageLightbox = "games" | "run";

function loadSaved(): Array<SavedMatchmaker> {
  try {
    const raw = localStorage.getItem(SAVED_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function MatchMakingPage() {
  const matchAgent = useMatchAgent();
  const identity = useIdentity();
  const { playerSlots } = useJoinSettings();
  const { keyboardBindings, setBackHandler, runNavAction } = useGlobalNav();
  // The match the iframe handed off (initiateRelay). Run here rather than on
  // a page of its own so the iframe stays loaded while the game runs.
  const [session, setSession] = useState<MatchSession | null>(null);
  const [lightbox, setLightbox] = useState<PageLightbox | null>(null);
  const closeLightbox = () => setLightbox(null);

  // No hosted default: a matchmaker is whatever URL the player enters.
  const [url, setUrl] = useState(() => localStorage.getItem(STORAGE_KEY) || "");
  const [title, setTitle] = useState("");
  const [savedUrls, setSavedUrls] = useState<Array<SavedMatchmaker>>(loadSaved);
  const [selectedSaved, setSelectedSaved] = useState("");
  const [connectedUrl, setConnectedUrl] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [connectionId, setConnectionId] = useState(-1);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);

  const {
    connectionError, pendingLightbox, sendMatchStatus, sendTrustedResult, navigateBack,
    resolveInstall, rejectInstall, closeInstallLightbox, resolveSelectionLightbox, cancelSelectionLightbox,
  } = useHostBridge({
      iframeRef,
      connectionId,
      matchAgent: matchAgent.settings,
      identityKeys: identity.keys,
      machineId: identity.machineId,
      playerSlots,
      onInitiateRelay: (next) => {
        setSession(next);
        setLightbox("run");
      },
      navBindings: { back: keyboardBindings.back, menu: keyboardBindings.menu },
      onNavAction: runNavAction,
    });

  // Back on this page, from either window: close this page's own lightbox
  // first, then let the matchmaker step back (leave its room, return to its
  // room list), and only leave the page once it's at its top level. The
  // install lightbox deliberately has no casual close (see below), so Back
  // does nothing while it's up; the selection board suspends nav entirely.
  const backStateRef = useRef({ lightbox, pendingLightbox, navigateBack });
  backStateRef.current = { lightbox, pendingLightbox, navigateBack };
  useEffect(() => {
    setBackHandler(async () => {
      const current = backStateRef.current;
      if (current.pendingLightbox) return true;
      if (current.lightbox) {
        setLightbox(null);
        return true;
      }
      return current.navigateBack();
    });
    return () => setBackHandler(null);
  }, [setBackHandler]);

  const run = useMatchRun(session, {
    onStatus: (status) => {
      sendMatchStatus(status);
      // Out of the way once the game window is up; back if something broke.
      if (status.status === "playing") setLightbox((open) => (open === "run" ? null : open));
      if (status.status === "error") setLightbox("run");
    },
    onTrustedResult: (relayRoomId, result) => sendTrustedResult({ relayRoomId, result }),
  });

  useEffect(() => {
    if (!connectionError) return;
    setConnecting(false);
    setErrorMessage(`Could not connect to the matchmaker at ${connectedUrl}.`);
  }, [connectionError, connectedUrl]);

  const handleConnect = (targetUrl: string = url) => {
    localStorage.setItem(STORAGE_KEY, targetUrl);
    // A fresh id per attempt remounts the <iframe> (it's keyed on it) and
    // rebuilds the bridge, even when reconnecting to the same URL.
    setConnectionId(Date.now());
    setErrorMessage(null);
    setConnectedUrl(targetUrl);
    setConnecting(true);
  };

  // Reconnect to whatever URL was last used, so returning users land in the
  // matchmaker without an extra click. A manual Connect button remains below
  // in case this first attempt fails (e.g. a stale/unreachable saved URL).
  useEffect(() => {
    if (url) handleConnect(url);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleUrlChange = (e: ChangeEvent<HTMLInputElement>) => {
    setUrl(e.target.value);
    setSelectedSaved("");
    // The iframe/bridge only ever target `connectedUrl`, so once the user
    // edits the field the in-flight connection is stale - drop it rather
    // than leaving `connecting` true against a URL that's no longer shown.
    setConnecting(false);
    setErrorMessage(null);
    setConnectionId(-1);
  };

  const handleIframeError = () => {
    setConnecting(false);
    setErrorMessage(`Failed to load the matchmaker at ${connectedUrl}.`);
  };

  const persistSaved = (next: Array<SavedMatchmaker>) => {
    setSavedUrls(next);
    localStorage.setItem(SAVED_STORAGE_KEY, JSON.stringify(next));
  };

  const handleSaveCurrent = () => {
    const trimmedTitle = title.trim();
    if (!trimmedTitle) return;
    const withoutExisting = savedUrls.filter((s) => s.title !== trimmedTitle);
    persistSaved([...withoutExisting, { title: trimmedTitle, url }]);
    setSelectedSaved(trimmedTitle);
  };

  const handleSelectSaved = (e: ChangeEvent<HTMLSelectElement>) => {
    const nextTitle = e.target.value;
    setSelectedSaved(nextTitle);
    const entry = savedUrls.find((s) => s.title === nextTitle);
    if (!entry) return;
    setTitle(entry.title);
    setUrl(entry.url);
    handleConnect(entry.url);
  };

  const handleDeleteSaved = () => {
    if (!selectedSaved) return;
    persistSaved(savedUrls.filter((s) => s.title !== selectedSaved));
    setSelectedSaved("");
  };

  const lightboxContent: Record<PageLightbox, ReactNode> = {
    games: <GameProcessList onHide={closeLightbox} />,
    run: run && <MatchRunPanel run={run} onHide={closeLightbox} />,
  };
  const openLightbox = lightbox && !pendingLightbox ? lightboxContent[lightbox] : null;

  return (
    <div className="page">
      <h1>Match Making</h1>
      <div style={{ display: "flex", flexDirection: "row", gap: "0.5rem" }}>
        <select value={selectedSaved} onChange={handleSelectSaved}>
          <option value="">Saved matchmakers...</option>
          {savedUrls.map((s) => (
            <option key={s.title} value={s.title}>{s.title}</option>
          ))}
        </select>
        <button type="button" onClick={handleDeleteSaved} disabled={!selectedSaved}>Delete</button>
      </div>
      <div style={{ display: "flex", flexDirection: "row", gap: "0.5rem" }}>
        <input
          placeholder="Title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
        <input
          style={{ flexGrow: 1 }}
          placeholder="Matchmaker URL"
          value={url}
          onChange={handleUrlChange}
        />
        <button type="button" onClick={handleSaveCurrent} disabled={!title.trim()}>Save</button>
        <button type="button" onClick={() => handleConnect()} disabled={!url.trim()}>Connect</button>
        <button type="button" onClick={() => setLightbox("games")}>Games</button>
      </div>

      {errorMessage && <p className="error">{errorMessage}</p>}

      {run && lightbox !== "run" && <MatchRunBar run={run} onShow={() => setLightbox("run")} />}

      {connecting && connectedUrl && (
        <div className="matchmaker-frame-wrap">
          <iframe
            key={connectionId}
            ref={iframeRef}
            src={connectedUrl}
            className="matchmaker-frame"
            title="Matchmaker"
            onError={handleIframeError}
          />
        </div>
      )}

      {openLightbox && <Lightbox onClose={closeLightbox}>{openLightbox}</Lightbox>}

      {pendingLightbox?.type === "install" && (
        // No backdrop-click close: a stray click mid-install would report "cancelled" to the
        // guest while match-agent keeps installing. The lightbox's own buttons close it.
        <Lightbox>
          <InstallGameLauncherLightbox
            pluginName={pendingLightbox.pluginName}
            onInstalled={resolveInstall}
            onFailed={rejectInstall}
            onClose={closeInstallLightbox}
          />
        </Lightbox>
      )}

      {pendingLightbox?.type === "selection" && (
        <Lightbox onClose={cancelSelectionLightbox}>
          <SelectionBoard
            rosterConfig={pendingLightbox.rosterConfig}
            playerSlots={playerSlots.slice(0, pendingLightbox.numPlayers)}
            pluginName={pendingLightbox.pluginName}
            matchAgentUrl={matchAgent.settings.url}
            matchAgentAuth={matchAgent.settings.authCode}
            onConfirm={resolveSelectionLightbox}
            onCancel={cancelSelectionLightbox}
          />
        </Lightbox>
      )}
    </div>
  );
}
