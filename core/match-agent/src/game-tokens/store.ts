import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join as pathJoin, dirname } from "node:path";
import { GameTokenInfo, CreateGameTokenRequest, CreateGameTokenResponse } from "@roster-lock/types";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS game_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  engine TEXT NOT NULL,
  origin TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  last_used_at INTEGER,
  last_user_agent TEXT
);
`;

type GameTokenRow = {
  id: string,
  token_hash: string,
  name: string,
  engine: string,
  origin: string | null,
  created_at: number,
  expires_at: number | null,
  last_used_at: number | null,
  last_user_agent: string | null,
};

function rowToInfo(row: GameTokenRow): GameTokenInfo {
  return {
    id: row.id,
    name: row.name,
    engine: row.engine,
    origin: row.origin,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    lastUsedAt: row.last_used_at,
    lastUserAgent: row.last_user_agent,
  };
}

// Only the hash is stored, so a copy of the file doesn't hand out working
// tokens. Plain sha256 is enough: tokens are 32 random bytes, not passwords.
function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

// A sibling of match-agent.json (like input-bindings.json), so tokens follow
// the same portable root - a player's USB carries the games they approved.
export function gameTokensFilePath(configFilePath: string): string {
  return pathJoin(dirname(configFilePath), "game-tokens.sqlite");
}

export type GameTokenStore = ReturnType<typeof openGameTokenStore>;

export function openGameTokenStore(dbLocation: string){
  mkdirSync(dirname(dbLocation), { recursive: true });
  const db = new DatabaseSync(dbLocation);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(SCHEMA);

  return {
    create(request: CreateGameTokenRequest, now = Date.now()): CreateGameTokenResponse {
      const token = randomBytes(32).toString("hex");
      const row: GameTokenRow = {
        id: randomUUID(),
        token_hash: hashToken(token),
        name: request.name,
        engine: request.engine,
        origin: request.origin ?? null,
        created_at: now,
        expires_at: request.expiresAt ?? null,
        last_used_at: null,
        last_user_agent: null,
      };
      db.prepare(`
        INSERT INTO game_tokens (id, token_hash, name, engine, origin, created_at, expires_at)
        VALUES (:id, :token_hash, :name, :engine, :origin, :created_at, :expires_at)
      `).run({
        id: row.id, token_hash: row.token_hash, name: row.name, engine: row.engine,
        origin: row.origin, created_at: row.created_at, expires_at: row.expires_at,
      });
      return { token, info: rowToInfo(row) };
    },

    list(): Array<GameTokenInfo> {
      const rows = db.prepare(`SELECT * FROM game_tokens ORDER BY created_at DESC`).all() as Array<GameTokenRow>;
      return rows.map(rowToInfo);
    },

    // Returns whether a token was removed.
    revoke(id: string): boolean {
      return db.prepare(`DELETE FROM game_tokens WHERE id = ?`).run(id).changes > 0;
    },

    findByToken(token: string): GameTokenInfo | undefined {
      const row = db.prepare(`SELECT * FROM game_tokens WHERE token_hash = ?`).get(hashToken(token)) as GameTokenRow | undefined;
      return row && rowToInfo(row);
    },

    touch(id: string, userAgent: string | null, now = Date.now()){
      db.prepare(`UPDATE game_tokens SET last_used_at = ?, last_user_agent = ? WHERE id = ?`).run(now, userAgent, id);
    },

    close(){
      db.close();
    },
  };
}
