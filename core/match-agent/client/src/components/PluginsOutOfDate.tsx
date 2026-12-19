import { useState } from "react";
import { syncPluginsForRelay } from "@roster-lock/ts-client";
import { MatchRunState } from "../hooks/useMatchRun";
import { useMatchAgent } from "../context/MatchAgentContext";

// Temporary (until rooms negotiate plugin versions): match-agent only checks
// plugins when joining a room, so a mismatch fails the room and the player
// must update before continuing - shown inside the run lightbox.
export function PluginsOutOfDate({ pluginsOutOfDate }: { pluginsOutOfDate: NonNullable<MatchRunState["pluginsOutOfDate"]> }) {
  const { settings } = useMatchAgent();
  const [status, setStatus] = useState<"idle" | "updating" | "updated" | "failed">("idle");
  const [error, setError] = useState<string | null>(null);

  const update = async () => {
    setStatus("updating");
    setError(null);
    try {
      await syncPluginsForRelay(pluginsOutOfDate.relayUrl, settings.authCode, settings.url);
      setStatus("updated");
    } catch (e) {
      setError((e as Error).message);
      setStatus("failed");
    }
  };

  return (
    <div className="plugins-out-of-date">
      <h2>Update plugins to continue</h2>
      <p>This match was cancelled because your plugins don't match the versions the room requires:</p>
      <ul>
        {pluginsOutOfDate.mismatches.map((m) => (
          <li key={m.package}>
            {m.package}: installed {m.installedVersion ?? "none"}, needs {m.pinnedVersion}
          </li>
        ))}
      </ul>
      {status === "updated" ? (
        <p>Plugins updated - you can join another match.</p>
      ) : (
        <button type="button" onClick={update} disabled={status === "updating"} autoFocus>
          {status === "updating" ? "Updating..." : "Update plugins"}
        </button>
      )}
      {error && <p className="error">Update failed: {error}. Restarting match-agent also updates plugins.</p>}
    </div>
  );
}
