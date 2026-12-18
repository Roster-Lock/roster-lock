import { useState } from "react";
import { useMatchAgent } from "../context/MatchAgentContext";
import { installGameLauncherPlugin } from "../api/matchAgent";
import { GameLauncherSettingsForm } from "./GameLauncherSettingsForm";

type Phase = "confirm" | "installing" | "installed" | "failed";

// Content for the Lightbox opened by the installGameLauncherPlugin bridge request. Starts by
// asking the user to confirm - the embedding game picked this plugin name, not the user, so
// nothing gets installed on their machine without them explicitly agreeing to it here. Only after
// that does it install the plugin package, then let the user finish local config (binaryLocation)
// with the same form the standalone /game-launcher/:pluginName route uses.
//
// The bridge request is settled as soon as the install itself finishes (onInstalled / onFailed),
// not when this lightbox closes - so the guest can refresh its plugin list right away, and
// closing the lightbox afterwards (onClose) can never turn a successful install into a
// "cancelled" rejection.
export function InstallGameLauncherLightbox({ pluginName, onInstalled, onFailed, onClose }: {
  pluginName: string,
  onInstalled: () => void,
  onFailed: (e: Error) => void,
  onClose: () => void,
}) {
  const { settings } = useMatchAgent();
  const [phase, setPhase] = useState<Phase>("confirm");
  const [error, setError] = useState<string | null>(null);

  const confirmInstall = () => {
    setPhase("installing");
    setError(null);
    installGameLauncherPlugin(settings.url, settings.authCode, pluginName)
      .then(() => {
        setPhase("installed");
        onInstalled();
      })
      .catch((e) => {
        const err = e instanceof Error ? e : new Error(String(e));
        setError(err.message);
        setPhase("failed");
        onFailed(err);
      });
  };

  return (
    <div className="page">
      <h1>Install {pluginName}</h1>
      {phase === "confirm" && (
        <>
          <p>This game wants to install the "{pluginName}" game launcher plugin on this machine.</p>
          <button type="button" onClick={confirmInstall}>Install</button>
          <button type="button" onClick={onClose}>Cancel</button>
        </>
      )}
      {phase === "installing" && (
        <>
          <p>Installing {pluginName}...</p>
          <div className="progress-bar progress-bar--indeterminate"><div className="progress-fill" /></div>
        </>
      )}
      {phase === "failed" && (
        <>
          <p className="error">Install failed: {error}</p>
          <button type="button" onClick={onClose}>Close</button>
        </>
      )}
      {phase === "installed" && (
        <>
          <p>Installed {pluginName}.</p>
          <GameLauncherSettingsForm pluginName={pluginName} />
          <button type="button" onClick={onClose}>Done</button>
        </>
      )}
    </div>
  );
}
