import { useEffect, useState } from "react";
import { Link, useParams } from "react-router";
import type { RosterLockV1Config, SuggestedSelection } from "@roster-lock/types";
import { removeSuggestedSelection, setSuggestedSelection } from "@roster-lock/shared";
import { useLightbox } from "../../../../components";
import { FileView } from "../../Selection/ScriptDictionary/pages/Views";
import { describeSuggestedConfig } from "../../Selection/PieceSelectionConfig/SuggestedSelections";
import { RosterLockPaths } from "../../../paths";
import { replaceParams } from "../../../../utils/router";

// engine.suggestedSelections: ready-made selection configs per piece type,
// usually copied from the game launcher plugin. New ones are made from a
// piece type's current config on its selection page ("Save the current
// config as a suggestion"); this is where they're renamed, described and
// removed.
export function SuggestedSelectionsEditor(
  { config, setConfig }: { config: RosterLockV1Config, setConfig: (v: RosterLockV1Config) => unknown },
){
  const params = useParams();
  const suggestions = config.engine.suggestedSelections ?? {};
  const pieceTypes = Object.keys(suggestions).sort();
  return (
    <div className="section">
      <h2>Suggested Selections</h2>
      <div style={{ opacity: 0.8 }}>
        Ready-made selection configs roster authors can start from. Add one by saving a piece
        type's current config from its selection page.
      </div>
      {pieceTypes.length === 0 && <div style={{ opacity: 0.8 }}>None yet.</div>}
      <div className="alternate-list">
        {pieceTypes.map((pieceType) => (
          <div key={pieceType} className="section">
            <h3>
              <Link to={replaceParams(RosterLockPaths.Selection.PieceSelection, { filePath: params.filePath, pieceType })}>
                <code>{pieceType}</code>
              </Link>
            </h3>
            {Object.keys(suggestions[pieceType]).sort().map((title) => (
              <SuggestionItem
                key={title}
                pieceType={pieceType}
                title={title}
                suggestion={suggestions[pieceType][title]}
                config={config}
                setConfig={setConfig}
              />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

function SuggestionItem(
  { pieceType, title, suggestion, config, setConfig }: {
    pieceType: string, title: string, suggestion: SuggestedSelection,
    config: RosterLockV1Config, setConfig: (v: RosterLockV1Config) => unknown,
  },
){
  const lightbox = useLightbox();
  const [editedTitle, setEditedTitle] = useState(title);
  useEffect(() => { setEditedTitle(title); }, [title]);
  const siblings = config.engine.suggestedSelections?.[pieceType] ?? {};
  const trimmed = editedTitle.trim();
  const titleProblem = (
    trimmed === "" ? "A title is required" :
    trimmed !== title && trimmed in siblings ? "Another suggestion already has this title" :
    null
  );

  function rename(){
    if(titleProblem || trimmed === title) return;
    setConfig(setSuggestedSelection(removeSuggestedSelection(config, pieceType, title), pieceType, trimmed, suggestion));
  }

  return (
    <div className="section">
      <div style={{ display: "flex", gap: "0.5rem", alignItems: "center" }}>
        <input
          type="text"
          value={editedTitle}
          onChange={(e) => setEditedTitle(e.target.value)}
          onBlur={rename}
          onKeyDown={(e) => { if(e.key === "Enter") rename(); }}
        />
        <span style={{ opacity: 0.7 }}>{describeSuggestedConfig(suggestion.config)}</span>
      </div>
      {titleProblem && <div className="error">{titleProblem}</div>}
      <div>
        <input
          type="text"
          placeholder="Description (optional)"
          style={{ width: "100%" }}
          value={suggestion.description ?? ""}
          onChange={(e) => {
            const { description: _old, ...rest } = suggestion;
            const description = e.target.value;
            setConfig(setSuggestedSelection(config, pieceType, title, description ? { ...rest, description } : rest));
          }}
        />
      </div>
      {Object.keys(suggestion.scriptDictionary).length > 0 && (
        <div>
          Scripts:{" "}
          {Object.entries(suggestion.scriptDictionary).sort(([a], [b]) => a.localeCompare(b)).map(([path, script]) => (
            <button key={path} onClick={() => lightbox.open(<FileView path={path} script={script} />)}>
              {path}
            </button>
          ))}
        </div>
      )}
      <button
        onClick={() => {
          if(!confirm(`Remove the suggestion "${title}" for ${pieceType}?`)) return;
          setConfig(removeSuggestedSelection(config, pieceType, title));
        }}
      >Remove</button>
    </div>
  );
}
