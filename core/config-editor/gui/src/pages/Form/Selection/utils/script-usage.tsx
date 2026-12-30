import { useMemo } from "react";
import { Link, useParams } from "react-router";
import {
  computeScriptUsage, removeScripts, ScriptConfigRef, ScriptImportGraph, ScriptUsage,
} from "@roster-lock/shared";
import { canonicalJSONStringify } from "@roster-lock/utils";
import { usePlugins } from "../../../../globals/agent";
import { usePromisedMemo } from "../../../../utils/react";
import { useRosterLock } from "../../Contexts/RosterLock";
import { useDraftScriptInfo } from "../../Contexts/DraftScriptInfo";
import { RosterLockPaths } from "../../../paths";
import { replaceParams } from "../../../../utils/router";

export type ScriptUsageInfo = {
  usage: Record<string, ScriptUsage>,
  // What each script imports, once traced (undefined without an agent).
  graph?: ScriptImportGraph,
  // pending: tracing; failed: the agent couldn't trace; untraced: no agent,
  // so only directly referenced scripts are known.
  status: "pending" | "failed" | "success" | "untraced",
  error?: string,
};

// Which scripts the selection config still uses. Imports are found by the
// connected agent loading every script (see traceScriptImports) - only
// re-traced when the scripts themselves change, since what a script imports
// doesn't depend on anything else in the lock.
export function useScriptUsage(): ScriptUsageInfo {
  const { value: lock } = useRosterLock();
  const plugins = usePlugins();
  const scriptsKey = useMemo(
    () => canonicalJSONStringify(lock.selection.scriptDictionary),
    [lock.selection.scriptDictionary],
  );
  const graph = usePromisedMemo(async () => {
    if(!plugins) return undefined;
    return plugins.traceScriptImports(lock);
  }, [plugins, scriptsKey]);

  const graphValue = graph.status === "success" ? graph.value : graph.previous ?? undefined;
  const usage = useMemo(
    () => computeScriptUsage(lock.selection, graphValue),
    [lock.selection, graphValue],
  );
  if(!plugins) return { usage, status: "untraced" };
  if(graph.status === "failed"){
    return {
      usage, graph: graphValue, status: "failed",
      error: graph.error instanceof Error ? graph.error.message : String(graph.error),
    };
  }
  return { usage, graph: graphValue, status: graph.status };
}

export function ScriptUsageBadge({ usage }: { usage: ScriptUsage | undefined }){
  if(!usage) return null;
  const key = usage.status === "used" ? usage.via ?? "config" : usage.status;
  const { label, title, color } = USAGE_BADGES[key];
  return (
    <span
      title={title}
      style={{
        marginLeft: "0.5rem", padding: "0 0.4rem", borderRadius: "0.25rem",
        fontSize: "0.8em", border: `1px solid ${color}`, color,
      }}
    >{label}</span>
  );
}

type BadgeKey = NonNullable<ScriptUsage["via"]> | Exclude<ScriptUsage["status"], "used">;
const USAGE_BADGES: Record<BadgeKey, { label: string, title: string, color: string }> = {
  config: { label: "Used by config", title: "Referenced directly by the selection config", color: "#2e8b57" },
  import: { label: "Imported", title: "Not referenced by the selection config, but imported by a script that's used", color: "#2e7d9b" },
  both: { label: "Used by config + imported", title: "Referenced by the selection config and imported by a script that's used", color: "#2e8b57" },
  unused: { label: "Unused", title: "Nothing in the selection config uses this script", color: "#c0392b" },
  unknown: {
    label: "Usage unknown",
    title: "Nothing known uses this script, but a used script has imports that couldn't be traced (or no agent is connected to trace them)",
    color: "#888888",
  },
};

// The element id a script's entry on the Available Scripts page carries, so
// other pages can link straight to it.
export function scriptAnchorId(path: string){
  return "script-" + encodeURIComponent(path);
}

// Links to everything that uses the script: the selection config entries
// that refer to it, and the scripts that import it.
export function ScriptUsers({ usage }: { usage: ScriptUsage | undefined }){
  const params = useParams();
  if(!usage) return null;
  const { referencedBy, importedBy } = usage;
  if(referencedBy.length === 0 && importedBy.length === 0) return null;
  const scriptsPage = replaceParams(RosterLockPaths.Selection.ScriptDictionary.AvailableScripts, params);
  return (
    <div style={{ fontSize: "0.9em" }}>
      {referencedBy.length > 0 && (
        <div>
          Referenced by:{" "}
          {referencedBy.map((at, i) => (
            <span key={i}>
              {i > 0 && ", "}
              <Link to={configRefPath(at, params)}>{describeConfigRef(at)}</Link>
            </span>
          ))}
        </div>
      )}
      {importedBy.length > 0 && (
        <div>
          Imported by:{" "}
          {importedBy.map((importer, i) => (
            <span key={importer}>
              {i > 0 && ", "}
              <Link to={{ pathname: scriptsPage, hash: scriptAnchorId(importer) }}><code>{importer}</code></Link>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function configRefPath(at: ScriptConfigRef, params: Record<string, string | undefined>){
  if(at.type === "global-validation") return replaceParams(RosterLockPaths.Selection.GlobalValidation, params);
  return replaceParams(RosterLockPaths.Selection.PieceSelection, { filePath: params.filePath, pieceType: at.pieceType });
}

function describeConfigRef(at: ScriptConfigRef){
  if(at.type === "global-validation") return `Global validation #${at.index + 1}`;
  if(at.type === "piece-validation") return `${at.pieceType} validation #${at.index + 1}`;
  return `${at.pieceType} merge script`;
}

// Lists scripts nothing uses anymore (e.g. after replacing a config with a
// suggestion) and offers to remove them. Renders nothing when there are none.
export function UnusedScriptsNotice({ usageInfo }: { usageInfo: ScriptUsageInfo }){
  const { value: lock, onChange: setLock } = useRosterLock();
  const { value: draft, onChange: setDraft } = useDraftScriptInfo();
  const unused = Object.entries(usageInfo.usage)
    .filter(([, usage]) => usage.status === "unused")
    .map(([path]) => path)
    .sort();

  if(usageInfo.status === "untraced"){
    return (
      <div style={{ opacity: 0.7 }}>
        Connect a match-agent to find scripts the selection config no longer uses.
      </div>
    );
  }
  if(usageInfo.status === "failed"){
    return <div className="error">Couldn't check which scripts are used: {usageInfo.error}</div>;
  }
  if(unused.length === 0) return null;
  return (
    <div className="section">
      <div>{unused.length === 1 ? "1 script is" : `${unused.length} scripts are`} no longer used:</div>
      <ul>{unused.map((path) => <li key={path}><code>{path}</code></li>)}</ul>
      <button
        onClick={() => {
          setLock(removeScripts(lock, unused));
          if(unused.some((path) => draft[path])){
            const clonedDraft = { ...draft };
            for(const path of unused) delete clonedDraft[path];
            setDraft(clonedDraft);
          }
        }}
      >Remove unused scripts</button>
    </div>
  );
}
