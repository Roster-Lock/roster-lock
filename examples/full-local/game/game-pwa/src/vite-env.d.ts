/// <reference types="vite/client" />

interface ImportMetaEnv {
  // Full match agent URL, for one that isn't on localhost.
  readonly VITE_MATCH_AGENT_URL?: string;
  // Port of a match agent on localhost (default 58732).
  readonly VITE_MATCH_AGENT_PORT?: string;
}
