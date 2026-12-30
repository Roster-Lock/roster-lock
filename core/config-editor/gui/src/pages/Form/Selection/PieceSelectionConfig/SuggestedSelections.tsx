import { useState } from "react";
import type { Count } from "@roster-lock/types";
import {
  applySuggestedSelection, findMatchingSuggestion, ScriptDictionaryConflictError,
  setSuggestedSelection, suggestionFromSelection,
} from "@roster-lock/shared";
import { useRosterLock } from "../../Contexts/RosterLock";
import { ScriptUsageInfo, UnusedScriptsNotice, useScriptUsage } from "../utils/script-usage";

// The engine's ready-made configs for this piece type. Using one copies it in
// (see applySuggestedSelection) - after that it's an ordinary config the
// author can keep editing; this only says whether it's still an exact copy.
// The current config can also be saved as a suggestion (engine authors).
export function SuggestedSelections({ pieceType }: { pieceType: string }){
  const { value: lock, onChange: setLock } = useRosterLock();
  const usageInfo = useScriptUsage();
  const [error, setError] = useState<string | null>(null);
  const suggestions = lock.engine.suggestedSelections?.[pieceType] ?? {};
  const titles = Object.keys(suggestions).sort();

  const matching = findMatchingSuggestion(lock, pieceType);

  function use(title: string){
    setError(null);
    if(!matching && !confirm(
      `Replace this piece type's current selection config with "${title}"? Your changes to it will be lost.`
    )) return;
    try {
      setLock(applySuggestedSelection(lock, pieceType, title));
    }catch(e){
      if(e instanceof ScriptDictionaryConflictError){
        setError(
          `"${title}" brings scripts that already exist with different content: ${e.paths.join(", ")}. ` +
          "Rename or remove those first."
        );
        return;
      }
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <div className="section">
      <h3>Suggested Selections</h3>
      {titles.length === 0 ? (
        <div style={{ opacity: 0.8 }}>The engine has no suggestions for {pieceType}.</div>
      ) : (
        <>
          <div style={{ opacity: 0.8 }}>
            {matching
              ? <>The current config is an exact copy of <b>{matching}</b>.</>
              : "The current config doesn't match any suggestion."}
          </div>
          <ul>
            {titles.map((title) => {
              const { description, config, scriptDictionary } = suggestions[title];
              const scripts = Object.keys(scriptDictionary);
              return (
                <li key={title}>
                  <b>{title}</b>
                  <span style={{ marginLeft: "0.5rem", opacity: 0.7 }}>{describeSuggestedConfig(config)}</span>
                  {description && <div>{description}</div>}
                  {scripts.length > 0 && (
                    <div style={{ opacity: 0.7 }}>Scripts: {scripts.join(", ")}</div>
                  )}
                  <button disabled={matching === title} onClick={() => use(title)}>
                    {matching === title ? "In use" : "Use"}
                  </button>
                </li>
              );
            })}
          </ul>
        </>
      )}
      {error && <div className="error">{error}</div>}
      <UnusedScriptsNotice usageInfo={usageInfo} />
      <SaveAsSuggestion pieceType={pieceType} usageInfo={usageInfo} />
    </div>
  );
}

// Copies the current config, and every script it needs, into
// engine.suggestedSelections - for engine authors building the set a
// game launcher plugin ships.
function SaveAsSuggestion({ pieceType, usageInfo }: { pieceType: string, usageInfo: ScriptUsageInfo }){
  const { value: lock, onChange: setLock } = useRosterLock();
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [message, setMessage] = useState<{ error: boolean, text: string } | null>(null);
  const current = lock.selection.piece[pieceType];
  if(current?.type !== "normal") return null;
  const exists = title in (lock.engine.suggestedSelections?.[pieceType] ?? {});

  return (
    <details>
      <summary>Save the current config as a suggestion</summary>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setMessage(null);
          const trimmed = title.trim();
          if(!trimmed) return setMessage({ error: true, text: "A title is required" });
          if(exists && !confirm(`Replace the existing suggestion "${trimmed}"?`)) return;
          try {
            const { suggestion, complete, droppedBanList } = suggestionFromSelection(
              lock, pieceType, usageInfo.graph, description.trim() || undefined,
            );
            setLock(setSuggestedSelection(lock, pieceType, trimmed, suggestion));
            setTitle("");
            setDescription("");
            const notes = [
              `Saved "${trimmed}".`,
              ...(droppedBanList ? ["The ban list was left out - a suggestion can't name roster pieces."] : []),
              ...(!complete ? [
                usageInfo.graph
                  ? "Some imports couldn't be traced, so scripts they load may be missing from it."
                  : "No agent is connected to trace imports, so only the scripts the config refers to directly were included.",
              ] : []),
            ];
            setMessage({ error: false, text: notes.join(" ") });
          }catch(err){
            setMessage({ error: true, text: err instanceof Error ? err.message : String(err) });
          }
        }}
      >
        <div>
          <input
            type="text" placeholder="Title, e.g. 1v1" value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
          {exists && <span style={{ marginLeft: "0.5rem", opacity: 0.7 }}>replaces the existing one</span>}
        </div>
        <div>
          <input
            type="text" placeholder="Description (optional)" value={description} style={{ width: "100%" }}
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>
        <button type="submit" disabled={usageInfo.status === "pending"}>
          {usageInfo.status === "pending" ? "Tracing imports..." : "Save suggestion"}
        </button>
      </form>
      {message && <div className={message.error ? "error" : undefined}>{message.text}</div>}
    </details>
  );
}

export function describeSuggestedConfig(
  config: { validation: { count: Count, unique: boolean }, mergeAlgorithm?: { src: string } },
){
  return [
    describeCount(config.validation.count),
    ...(config.validation.unique ? ["unique"] : []),
    ...(config.mergeAlgorithm ? [`merged by ${config.mergeAlgorithm.src}`] : []),
  ].join(", ");
}

function describeCount(count: Count): string {
  if(count === "*") return "any number of picks";
  if(Array.isArray(count)){
    return `${count[0]}-${count[1] === "*" ? "any" : count[1]} picks`;
  }
  return count === 1 ? "1 pick" : `${count} picks`;
}
