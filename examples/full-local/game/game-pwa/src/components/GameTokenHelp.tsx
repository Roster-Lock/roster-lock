import { useState } from "react";
import { ENGINE_NAME } from "@roster-lock/example-game-engine";

// What to enter on match-agent's Game Tokens page so the token works here.
// A token is scoped to one engine and one website, so both have to match
// exactly - shown as copyable values rather than buried in a sentence.
export function GameTokenHelp() {
  return (
    <div className="game-token-help">
      <p>Create a game token on your match agent's Game Tokens page with:</p>
      <dl>
        <dt>Engine</dt>
        <dd><CopyableValue value={ENGINE_NAME} /></dd>
        <dt>Website</dt>
        <dd><CopyableValue value={window.location.origin} /></dd>
      </dl>
      <p className="status">
        It only lets this site download and read that engine's pieces - never use your match agent's auth code
        here, which can run programs on your computer.
      </p>
    </div>
  );
}

function CopyableValue({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard can be unavailable (permissions, insecure context) - the
      // value is still on screen to select by hand.
    }
  }

  return (
    <span className="copyable-value">
      <code>{value}</code>
      <button type="button" className="secondary" onClick={copy}>
        {copied ? "Copied" : "Copy"}
      </button>
    </span>
  );
}
