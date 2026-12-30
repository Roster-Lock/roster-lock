import { RosterLockV1Config } from "@roster-lock/types";
import { useRosterLock } from "../../../../Contexts/RosterLock";
import { useDraftScriptInfo } from "../../../../Contexts/DraftScriptInfo";
import { FileSummary } from "./FileSummary";
import { InfoSummary } from "./InfoSummary";
import { cloneJSON } from "@roster-lock/utils";

import { updateScriptRefs, removeScriptRef } from "./scriptRef";
import { useTrackedKey } from "../../../../../../utils/react"
import {
  ScriptUsageBadge, ScriptUsers, UnusedScriptsNotice, scriptAnchorId, useScriptUsage,
} from "../../../utils/script-usage";
import { useEffect } from "react";
import { useLocation } from "react-router";

export function CurrentFilesPage(){
  const { value: lock, onChange: setLock } = useRosterLock();
  const { value: draft, onChange: setDraft } = useDraftScriptInfo();
  const trackedKeys = useTrackedKey();
  const files = lock.selection.scriptDictionary;
  const usageInfo = useScriptUsage();
  // "Imported by" links elsewhere point at #script-<path>; client-side
  // navigation doesn't scroll to a hash on its own.
  const { hash } = useLocation();
  useEffect(() => {
    if(!hash) return;
    document.getElementById(hash.slice(1))?.scrollIntoView({ block: "start" });
  }, [hash]);
  return (
    <>
      <UnusedScriptsNotice usageInfo={usageInfo} />
      <div>Files</div>
      <ul>
        {Object.entries(files).sort(trackedKeys.sortEntries).map(([path, file])=>{
          return (
            <li key={trackedKeys.findOrCreate(path)} id={scriptAnchorId(path)} className="section" >
              <ScriptUsageBadge usage={usageInfo.usage[path]} />
              <ScriptUsers usage={usageInfo.usage[path]} />
              <FileSummary
                value={{ path, file }}
                onChange={(updated)=>{
                  trackedKeys.update(path, updated.path);
                  const cloned = cloneJSON(lock)
                  delete cloned.selection.scriptDictionary[path];
                  cloned.selection.scriptDictionary[updated.path] = updated.file
                  updateScriptRefs(cloned, path, updated.path)
                  setLock(cloned);
                  if(draft[path]){
                    const clonedDraft = cloneJSON(draft);
                    delete clonedDraft[path]
                    clonedDraft[updated.path] = draft[path];
                    setDraft(clonedDraft);
                  }
                }}
                allEntries={lock.selection.scriptDictionary}
                onRemove={()=>{
                  trackedKeys.delete(path);
                  const cloned = cloneJSON(lock)
                  if(!removeScriptRef(cloned, path)) return;
                  delete cloned.selection.scriptDictionary[path];
                  setLock(cloned);
                  if(draft[path]){
                    const clonedDraft = cloneJSON(draft);
                    delete clonedDraft[path]
                    setDraft(clonedDraft);
                  }
                }}
              />
              <InfoSummary
                value={{ path, file }}
                onChange={(updated)=>{
                  trackedKeys.update(path, updated.path);
                  const cloned = cloneJSON(lock)
                  delete cloned.selection.scriptDictionary[path];
                  cloned.selection.scriptDictionary[updated.path] = updated.file
                  updateScriptRefs(cloned, path, updated.path)
                  setLock(cloned);
                  if(draft[path]){
                    const clonedDraft = cloneJSON(draft);
                    delete clonedDraft[path]
                    clonedDraft[updated.path] = draft[path];
                    setDraft(clonedDraft);
                  }
                }}
              />
            </li>
          )
        })}
      </ul>
    </>
  )
}

