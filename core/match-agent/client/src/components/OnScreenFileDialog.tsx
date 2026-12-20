import { MutableRefObject, RefObject, useEffect, useState } from "react";
import { RosterLockV1Config } from "@roster-lock/types";
import { useMatchAgent } from "../context/MatchAgentContext";
import { useGlobalNav, FileDialogState } from "../context/GlobalNavContext";
import { listRosterLocks, readRosterLock, RosterLockFolderListing, RosterLockFileSummary } from "../api/matchAgent";
import { backHint } from "../utils/inputLabels";

type FileCheck =
  | { status: "checking" }
  | { status: "valid", config: RosterLockV1Config }
  | { status: "invalid", reason: string };

// "all", "invalid" (not a usable roster lock, .json or not), or
// "engine:<name>".
type EngineFilter = string;
const ALL = "all";
const INVALID = "invalid";
const engineFilter = (name: string) => `engine:${name}`;

function matchesFilter(file: RosterLockFileSummary, filter: EngineFilter): boolean {
  if (filter === ALL) return true;
  if (filter === INVALID) return file.status !== "valid";
  return file.status === "valid" && engineFilter(file.engine.name) === filter;
}

function FileIcon({ json }: { json: boolean }) {
  // Plain inline SVG: no icon library in this client, and emoji render
  // differently on every OS. Lined page = .json, blank page = anything else.
  return (
    <svg className="onscreen-file-dialog-icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <path d="M3 1.5h6.5L13 5v9.5H3z" fill="none" stroke="currentColor" strokeWidth="1.2" />
      <path d="M9.5 1.5V5H13" fill="none" stroke="currentColor" strokeWidth="1.2" />
      {json && <path d="M5.5 8.5h5M5.5 11h5" stroke="currentColor" strokeWidth="1.2" />}
    </svg>
  );
}

function fileDetail(file: RosterLockFileSummary): string {
  if (file.status === "valid") return [file.engine.name, file.engine.version].filter(Boolean).join(" ");
  if (file.status === "invalid") return "Not a valid roster lock";
  return "Not a .json file";
}

// An in-page picker for the files in match-agent's configured
// rosterLockFolder - deliberately that one folder only, with no way to
// navigate elsewhere: the match-agent API is reachable by any game that
// implements roster lock, so it must never become a way to read the rest
// of the machine (see util-routers/file-system/resolve-within-root.ts).
// Files from anywhere else go through PreviewRoster's plain <input
// type="file">, which the browser grants one file at a time without
// match-agent being involved.
//
// Every control is a plain <button>/<select>, so the whole dialog works
// through the same Move/Select/Back scheme (GlobalNavContext) as the rest
// of the shell - Left/Right steps the engine filter. Picking a file shows
// its details before it can be used. Opened via useGlobalNav().pickFile(),
// not mounted directly.
export function OnScreenFileDialog({ containerRef, backRef, state }: {
  containerRef: RefObject<HTMLDivElement | null>,
  // GlobalNavContext calls this on Back before closing the dialog; true
  // means the dialog handled it (returned from a file's details to the
  // list).
  backRef: MutableRefObject<(() => boolean) | null>,
  state: FileDialogState | null,
}) {
  const { settings } = useMatchAgent();
  const { inputDevice, keyboardBindings, gamepadBindings } = useGlobalNav();
  const [listing, setListing] = useState<RosterLockFolderListing | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  // Kept across openings, so reopening the dialog shows the same engine.
  const [filter, setFilter] = useState<EngineFilter>(ALL);
  const [selected, setSelected] = useState<RosterLockFileSummary | null>(null);
  const [check, setCheck] = useState<FileCheck | null>(null);

  useEffect(() => {
    setListing(null);
    setListError(null);
    setSelected(null);
    setCheck(null);
    if (!state) return;
    let cancelled = false;
    listRosterLocks(settings.url, settings.authCode)
      .then((result) => { if (!cancelled) setListing(result); })
      .catch((e) => { if (!cancelled) setListError(e.message); });
    return () => { cancelled = true; };
  }, [state, settings.url, settings.authCode]);

  useEffect(() => {
    if (!selected) return;
    let cancelled = false;
    setCheck({ status: "checking" });
    readRosterLock(settings.url, settings.authCode, selected.path)
      .then((config) => { if (!cancelled) setCheck({ status: "valid", config }); })
      .catch((e) => { if (!cancelled) setCheck({ status: "invalid", reason: e.message }); });
    return () => { cancelled = true; };
  }, [selected, settings.url, settings.authCode]);

  const closeDetails = () => { setSelected(null); setCheck(null); };
  backRef.current = selected ? () => { closeDetails(); return true; } : null;

  const files = listing?.files ?? [];
  const engines = Array.from(new Set(
    files.flatMap((file) => (file.status === "valid" ? [file.engine.name] : []))
  )).sort((a, b) => a.localeCompare(b));
  const hasInvalid = files.some((file) => file.status !== "valid");
  // A remembered engine that's no longer in the folder falls back to all.
  const activeFilter = filter === ALL
    || (filter === INVALID && hasInvalid)
    || engines.some((name) => engineFilter(name) === filter) ? filter : ALL;
  const shown = files.filter((file) => matchesFilter(file, activeFilter));

  // GlobalNavContext only focuses the dialog when it first opens - moving
  // between the list and a file's details is tracked here, so focus
  // follows it. Lands on the first file rather than the filter, since
  // picking a file is the usual thing to do.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const first = container.querySelector<HTMLElement>(".onscreen-file-dialog-body button:not([disabled])")
      ?? container.querySelector<HTMLElement>("select, button");
    first?.focus();
  }, [listing, selected, check?.status, containerRef]);

  if (!state) return null;

  const backLabel = backHint(inputDevice, keyboardBindings, gamepadBindings);
  const count = (predicate: (file: RosterLockFileSummary) => boolean) => files.filter(predicate).length;

  return (
    <div className="onscreen-keyboard-backdrop">
      <div className="onscreen-file-dialog" ref={containerRef}>
        <div className="onscreen-file-dialog-header">
          <strong>{selected ? selected.name : "Roster Lock Folder"}</strong>
          <span className="onscreen-file-dialog-path">{selected?.path ?? listing?.path ?? "Loading..."}</span>
        </div>

        {!selected && (
          <label className="onscreen-file-dialog-filter">
            Engine
            <select value={activeFilter} onChange={(e) => setFilter(e.target.value)}>
              <option value={ALL}>All files ({files.length})</option>
              {engines.map((name) => (
                <option key={name} value={engineFilter(name)}>
                  {name || "(unnamed engine)"} ({count((f) => f.status === "valid" && f.engine.name === name)})
                </option>
              ))}
              {hasInvalid && (
                <option value={INVALID}>Not a roster lock ({count((f) => f.status !== "valid")})</option>
              )}
            </select>
          </label>
        )}

        <div className="onscreen-file-dialog-body">
          {selected ? (
            <div className="onscreen-file-dialog-check">
              {check?.status === "checking" && <p>Checking...</p>}
              {check?.status === "valid" && (
                <>
                  <p className="success">Valid roster lock</p>
                  <dl className="onscreen-file-dialog-details">
                    <dt>Title</dt><dd>{check.config.title}</dd>
                    <dt>Author</dt><dd>{check.config.author}</dd>
                    <dt>Engine</dt><dd>{check.config.engine?.name} {check.config.engine?.version}</dd>
                    <dt>Rosters</dt><dd>{Object.keys(check.config.rosters ?? {}).length}</dd>
                  </dl>
                  <button type="button" onClick={() => state.resolve(selected.path)}>Use this file</button>
                </>
              )}
              {check?.status === "invalid" && (
                <>
                  <p className="error">Not a valid roster lock</p>
                  <p className="onscreen-file-dialog-reason">{check.reason}</p>
                </>
              )}
              <button type="button" onClick={closeDetails}>Back to files ({backLabel})</button>
            </div>
          ) : (
            <div className="onscreen-file-dialog-list">
              {listError && <p className="error">{listError}</p>}
              {shown.map((file) => (
                <button
                  key={file.path}
                  type="button"
                  data-name={file.name}
                  data-status={file.status}
                  onClick={() => setSelected(file)}
                >
                  <FileIcon json={file.status !== "other"} />
                  <span className="onscreen-file-dialog-name">
                    {file.status === "valid" && file.title ? file.title : file.name}
                    {file.status === "valid" && file.title && (
                      <span className="onscreen-file-dialog-filename">{file.name}</span>
                    )}
                  </span>
                  <span className="onscreen-file-dialog-detail">{fileDetail(file)}</span>
                </button>
              ))}
              {listing && files.length === 0 && (
                <p className="onscreen-file-dialog-empty">
                  No files in the roster-lock folder. Copy roster-lock .json files into it to see them here.
                </p>
              )}
            </div>
          )}
        </div>

        <div className="onscreen-file-dialog-footer">
          <button type="button" className="onscreen-file-dialog-cancel" onClick={() => state.resolve(null)}>
            {selected ? "Close" : `Close (${backLabel})`}
          </button>
        </div>
      </div>
    </div>
  );
}
