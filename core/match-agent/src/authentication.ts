import { uint8ArrayToHex } from "@roster-lock/utils";
import { GenericHandlerCallback } from "@roster-lock/utils"
import { IncomingMessage } from "http";
import { timingSafeEqual } from "node:crypto";
import { GameTokenInfo } from "@roster-lock/types";
import { HTTPError } from "./utils/http-router";
import { GameTokenStore } from "./game-tokens/store";
import { RateLimiter, createRateLimiter } from "./game-tokens/rate-limit";

export function generateAuthCode(length = 32){
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return uint8ArrayToHex(bytes);
}

// Who made a request, once one of the gates below has let it through.
//   admin - the match-agent auth code (match-agent-client, config-editor).
//   game  - a game token: piece/sync routes only, one engine.
export type Credential =
  | { kind: "admin" }
  | { kind: "game", token: GameTokenInfo };

// Keyed by the request object so handlers deeper in the router (which only
// see { req, res } / { req, ws }) can ask who's calling - see
// requireEngineAccess.
const credentials = new WeakMap<IncomingMessage, Credential>();

export function getCredential(req: IncomingMessage): Credential | undefined {
  return credentials.get(req);
}

// Game tokens are scoped to one engine. Game routes call this once they've
// parsed which engine a request is about (it's in the body, which middleware
// can't read without consuming the stream the handler needs).
export function requireEngineAccess(req: IncomingMessage, engineName: string){
  const credential = credentials.get(req);
  if(!credential) throw new HTTPError(401, "User Required");
  if(credential.kind === "admin") return;
  if(credential.token.engine !== engineName){
    throw new HTTPError(403, `This game token is for engine "${credential.token.engine}", not "${engineName}"`);
  }
}

// Authorization header, or ?authorization= for WebSockets (browsers can't
// set headers on a WebSocket upgrade).
function readCredentialString(req: IncomingMessage): string | undefined {
  const authHeader = req.headers["authorization"];
  if(authHeader){
    if(!authHeader.startsWith("Bearer ")) throw new HTTPError(401, "Invalid User");
    return authHeader.slice("Bearer ".length);
  }
  const url = new URL(req.url || "/", "http://localhost:80");
  return url.searchParams.get("authorization") ?? undefined;
}

function sameString(a: string, b: string){
  const aBuf = Buffer.from(a);
  const bBuf = Buffer.from(b);
  return aBuf.length === bBuf.length && timingSafeEqual(aBuf, bBuf);
}

function checkGameToken(req: IncomingMessage, token: GameTokenInfo, rateLimiter: RateLimiter, now: number){
  if(token.expiresAt !== null && token.expiresAt <= now){
    throw new HTTPError(401, "Game token expired");
  }
  const origin = req.headers["origin"];
  if(token.origin === null){
    // Native-only: a website using it means it was pasted somewhere it
    // shouldn't have been.
    if(origin) throw new HTTPError(403, "This game token is for native games only");
  } else if(origin !== token.origin){
    throw new HTTPError(403, "This game token isn't for this website");
  }
  if(!rateLimiter.take(token.id, now)){
    throw new HTTPError(429, "Too many requests for this game token");
  }
}

export type AuthOptions = {
  authCode: string,
  gameTokens: GameTokenStore,
  rateLimiter?: RateLimiter,
};

export function createAuth({ authCode, gameTokens, rateLimiter = createRateLimiter() }: AuthOptions){
  function gate(allowGameTokens: boolean): GenericHandlerCallback<{ req: IncomingMessage }>{
    return ({ req }, routeInfo, next)=>{
      const presented = readCredentialString(req);
      if(!presented) throw new HTTPError(401, "User Required");

      if(sameString(presented, authCode)){
        credentials.set(req, { kind: "admin" });
        return next();
      }

      const token = gameTokens.findByToken(presented);
      if(!token) throw new HTTPError(401, "Invalid User");
      if(!allowGameTokens) throw new HTTPError(403, "Game tokens can't use this route");

      const now = Date.now();
      checkGameToken(req, token, rateLimiter, now);
      gameTokens.touch(token.id, req.headers["user-agent"] ?? null, now);
      credentials.set(req, { kind: "game", token });
      next();
    };
  }
  return {
    // Auth code only.
    adminOnly: gate(false),
    // Auth code, or a game token (engine checked by the route itself, via
    // requireEngineAccess).
    adminOrGame: gate(true),
    rateLimiter,
  };
}

export type Auth = ReturnType<typeof createAuth>;

import { jsonBody, HTTPRequestHandler } from "./utils/http-router";
import z, { ZodType } from "zod";
const authCodeSchema: ZodType<{ authCode: string }> = z.object({
  authCode: z.string()
})
export const validateAuthCode: (authCode: string)=>HTTPRequestHandler = (authCode)=>{
  return async ({ req, res })=>{
    const body = await jsonBody(req);
    const parsed = authCodeSchema.safeParse(body);
    if(!parsed.success){
      throw new HTTPError(400, "Bad body")
    }
    const isValid = sameString(authCode, parsed.data.authCode);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(isValid));
  }
}
