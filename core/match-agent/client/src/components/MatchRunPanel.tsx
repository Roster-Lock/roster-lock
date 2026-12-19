import { MatchPhase, MatchRunState } from "../hooks/useMatchRun";
import { RelayRoomStatus } from "./RelayRoomStatus";
import { PluginsOutOfDate } from "./PluginsOutOfDate";

const PHASE_LABELS: Record<MatchPhase, string> = {
  selecting: "Agreeing on selections",
  downloading: "Downloading",
  starting: "Starting the game...",
  playing: "Match in progress - the game is running in its own window",
  ended: "Match finished",
  error: "Match failed",
};

export function matchPhaseLabel(phase: MatchPhase): string {
  return PHASE_LABELS[phase];
}

// match-agent's room states (room-handler-bridge/steps.ts) during selection.
const SELECTION_STATE_LABELS: Record<string, string> = {
  "user-selection": "Sending your encrypted selections...",
  "all-selection-for-user-decryption": "Exchanging decryption keys...",
  "all-decryption-for-user-final": "Resolving the final selection (may run the roster's selection scripts)...",
};

function roomStateLabel(roomState: string): string {
  return SELECTION_STATE_LABELS[roomState] ?? roomState;
}

// The download/start progress for the match pages/MatchMaking is running
// (see hooks/useMatchRun). Shown in a lightbox the player can hide - the
// match keeps going either way.
export function MatchRunPanel({ run, onHide }: { run: MatchRunState, onHide: () => void }) {
  return (
    <div className="match-run-panel">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "0.5rem" }}>
        <h1>{matchPhaseLabel(run.phase)}</h1>
        <button type="button" onClick={onHide}>Hide</button>
      </div>
      {run.pluginsOutOfDate
        ? <PluginsOutOfDate pluginsOutOfDate={run.pluginsOutOfDate} />
        : run.error && <p className="error">{run.error}</p>}
      {(run.phase === "selecting" || run.phase === "downloading") && run.roomState && <p>{roomStateLabel(run.roomState)}</p>}
      <RelayRoomStatus run={run} />
    </div>
  );
}

// The one-line stand-in shown above the iframe while the panel is hidden.
export function MatchRunBar({ run, onShow }: { run: MatchRunState, onShow: () => void }) {
  return (
    <div className="match-run-bar">
      <span>
        {matchPhaseLabel(run.phase)}
        {run.phase === "downloading" ? ` - ${Math.round(run.overall)}%` : ""}
      </span>
      <button type="button" onClick={onShow}>Show</button>
    </div>
  );
}
