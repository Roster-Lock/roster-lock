import { useEffect, useState } from "react";
import { RosterLockV1Config, UserSelection } from "@roster-lock/types";
import { useMatchAgent } from "../../context/MatchAgentContext";
import { useJoinSettings } from "../../context/JoinSettingsContext";
import { useGlobalNav } from "../../context/GlobalNavContext";
import { readRosterLock, listAvailableGameLaunchers, AvailableGameLauncher } from "../../api/matchAgent";
import { SelectionBoard } from "../../components/Selection";

type PickedRoster = { label: string, config: RosterLockV1Config };

// Same light check match-agent's /util/file-system/roster-lock route
// makes - just enough to catch "this is some other JSON file".
function parseRosterLock(name: string, contents: string): RosterLockV1Config {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch (e) {
    throw new Error(`${name} is not valid JSON: ${(e as Error).message}`);
  }
  if (typeof parsed !== "object" || parsed === null || !("engine" in parsed) || !("rosters" in parsed)) {
    throw new Error(`${name} doesn't look like a roster-lock config (missing engine/rosters)`);
  }
  return parsed as RosterLockV1Config;
}

// Opens a SelectionBoard against a roster-lock config - no matchmaker,
// room, or live service (and so none of the Docker services/real login
// flow those need) involved at all. Before this page existed,
// SelectionBoard could only ever be reached via a live
// bridge.requestSelection round-trip (see MatchMakingPage's
// pendingLightbox).
//
// Two ways to pick one, on purpose:
// - "Browse roster-lock folder" - the on-screen dialog, gamepad-reachable,
//   but limited to match-agent's configured rosterLockFolder. The
//   match-agent API is reachable by any game implementing roster lock, so
//   it never reads files outside that folder.
// - A plain file input - any file on the machine, but granted by the
//   browser one file at a time, never through match-agent's API.
export function PreviewRosterPage() {
  const { settings } = useMatchAgent();
  const { playerSlots } = useJoinSettings();
  const { pickFile } = useGlobalNav();

  const [picked, setPicked] = useState<PickedRoster | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [launchers, setLaunchers] = useState<Array<AvailableGameLauncher>>([]);
  const [pluginName, setPluginName] = useState("");

  const [rosterConfig, setRosterConfig] = useState<RosterLockV1Config | null>(null);
  const [result, setResult] = useState<Record<number, UserSelection> | null>(null);

  useEffect(() => {
    listAvailableGameLaunchers(settings.url, settings.authCode)
      .then((list) => {
        setLaunchers(list);
        setPluginName((current) => current || list[0]?.pluginName || "");
      })
      .catch((e) => setError(e.message));
  }, [settings]);

  const pickWith = async (load: () => Promise<PickedRoster | null>) => {
    setBusy(true);
    setError(null);
    try {
      const next = await load();
      if (next) setPicked(next);
    } catch (e) {
      setPicked(null);
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const browseRosterLockFolder = () => pickWith(async () => {
    const name = await pickFile();
    if (!name) return null;
    return { label: name, config: await readRosterLock(settings.url, settings.authCode, name) };
  });

  const pickFromDisk = (file: File | undefined) => pickWith(async () => {
    if (!file) return null;
    return { label: file.name, config: parseRosterLock(file.name, await file.text()) };
  });

  if (rosterConfig && pluginName) {
    if (result) {
      return (
        <div className="page">
          <h1>Preview Roster</h1>
          <p>Confirmed - this is just a preview, so nothing further happens with this selection.</p>
          <pre className="preview-roster-result">{JSON.stringify(result, null, 2)}</pre>
          <button type="button" onClick={() => setResult(null)}>Back to selection</button>
        </div>
      );
    }
    return (
      <div className="page">
        <h1>Preview Roster</h1>
        <SelectionBoard
          rosterConfig={rosterConfig}
          playerSlots={playerSlots}
          pluginName={pluginName}
          matchAgentUrl={settings.url}
          matchAgentAuth={settings.authCode}
          onConfirm={setResult}
          onCancel={() => setRosterConfig(null)}
        />
      </div>
    );
  }

  return (
    <div className="page">
      <h1>Preview Roster</h1>
      <p>
        Pick a roster-lock config and try out its selection board - no matchmaker, room, or live service needed.
      </p>
      <button type="button" disabled={busy} onClick={browseRosterLockFolder}>Browse roster-lock folder...</button>
      <label>
        Or open any file on this computer
        <input
          type="file"
          accept=".json,application/json"
          disabled={busy}
          onChange={(e) => { pickFromDisk(e.target.files?.[0]); e.target.value = ""; }}
        />
      </label>
      {picked && <p className="preview-roster-picked">Selected: {picked.label}</p>}
      <label>
        Game launcher
        <select value={pluginName} onChange={(e) => setPluginName(e.target.value)}>
          {launchers.length === 0 && <option value="">No game-launcher plugins installed</option>}
          {launchers.map((l) => (
            <option key={l.pluginName} value={l.pluginName}>{l.publicInfo.title}</option>
          ))}
        </select>
      </label>
      <button
        type="button"
        disabled={busy || !picked || !pluginName}
        onClick={() => { setResult(null); setRosterConfig(picked!.config); }}
      >
        Open selection board
      </button>
      {error && <p className="error">{error}</p>}
    </div>
  );
}
