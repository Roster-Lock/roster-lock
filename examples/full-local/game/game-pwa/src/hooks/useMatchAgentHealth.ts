import { useEffect, useState } from "react";

// What match-agent's unauthenticated GET /health answers with
// (core/match-agent/src/index.ts startServer) - checking `whoami` tells a
// match agent apart from whatever else happens to be listening on the port.
const MATCH_AGENT_WHOAMI = "A Roster-Lock Match Agent";

const DEBOUNCE_MS = 400;
const TIMEOUT_MS = 3000;

export type MatchAgentHealth =
  | { state: "checking" }
  | { state: "invalid-url" }
  | { state: "found" }
  | { state: "not-a-match-agent" }
  | { state: "unreachable" };

async function checkMatchAgent(url: string, signal: AbortSignal): Promise<MatchAgentHealth> {
  let healthUrl: URL;
  try {
    healthUrl = new URL("/health", url);
  } catch {
    return { state: "invalid-url" };
  }
  let response: Response;
  try {
    response = await fetch(healthUrl, { signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) });
  } catch {
    // Refused connection, timeout, or a CORS rejection from something that
    // isn't a match agent - from a browser these all look the same.
    return { state: "unreachable" };
  }
  try {
    const body = await response.json();
    console.log("WhoAMI:", body?.whoami, MATCH_AGENT_WHOAMI)
    if (response.ok && body?.whoami === MATCH_AGENT_WHOAMI) return { state: "found" };
  } catch {
    // Not JSON - fall through.
  }
  return { state: "not-a-match-agent" };
}

// Re-checks (debounced) whenever `url` changes; a newer URL aborts the
// previous in-flight check so a slow old answer can't overwrite a newer one.
export function useMatchAgentHealth(url: string): MatchAgentHealth {
  const [health, setHealth] = useState<MatchAgentHealth>({ state: "checking" });

  useEffect(() => {
    setHealth({ state: "checking" });
    const controller = new AbortController();
    const timer = setTimeout(() => {
      checkMatchAgent(url, controller.signal).then((result) => {
        if (!controller.signal.aborted) setHealth(result);
      });
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [url]);

  return health;
}
