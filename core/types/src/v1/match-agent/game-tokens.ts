// Game tokens: what games use to reach match-agent instead of its auth code.
// A token only reaches the piece/sync routes, and only for one engine (see
// docs/tickets/game-auth.md). The user creates them by hand in
// match-agent-client and pastes the token into the game.

export type GameTokenInfo = {
  id: string,
  // What the user called it, so they know which game it's for.
  name: string,
  // Engine name only - versions change between locks.
  engine: string,
  // When set, requests must carry exactly this Origin header. When null the
  // token is for a native game: any request that has an Origin header is
  // rejected, so the token is useless if pasted into a website.
  origin: string | null,
  createdAt: number,
  // null = never expires.
  expiresAt: number | null,
  lastUsedAt: number | null,
  // User-Agent of the most recent request - display only, never enforced.
  lastUserAgent: string | null,
};

export type CreateGameTokenRequest = {
  name: string,
  engine: string,
  origin?: string | null,
  // Epoch ms. Omitted/null = never expires.
  expiresAt?: number | null,
};

// The token itself is only ever returned here - match-agent keeps a hash.
export type CreateGameTokenResponse = {
  token: string,
  info: GameTokenInfo,
};

// What a game sees about the token it holds (GET /v1/game-token/self).
export type GameTokenSelf = Pick<GameTokenInfo, "name" | "engine" | "origin" | "expiresAt">;
