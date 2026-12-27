import z, { ZodType } from "zod";
import { CreateGameTokenRequest, GameTokenSelf } from "@roster-lock/types";
import { HTTPRouter, HTTPRequestHandler, HTTPError, jsonBody } from "../utils/http-router";
import { getCredential } from "../authentication";
import { GameTokenStore } from "./store";
import { RateLimiter } from "./rate-limit";

// An origin exactly as browsers send it: scheme + host (+ port), nothing else.
const originSchema = z.string().refine((value)=>{
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && url.origin === value;
  }catch{
    return false;
  }
}, { message: "Expected an origin like https://game.example.com (no path or trailing slash)" });

const createSchema: ZodType<CreateGameTokenRequest> = z.object({
  name: z.string().trim().min(1).max(100),
  engine: z.string().trim().min(1).max(100),
  origin: originSchema.nullable().optional(),
  expiresAt: z.number().int().positive().nullable().optional(),
}).strict();

// Mounted behind the admin gate (auth code only) at /admin/game-tokens - the
// Game Tokens page in match-agent-client and headless tests both use these.
export function createGameTokenAdminRouter(store: GameTokenStore, rateLimiter: RateLimiter){
  const router = new HTTPRouter();

  router.get("/", ({ res })=>{
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(store.list()));
  });

  router.post("/", async ({ req, res })=>{
    const parsed = createSchema.safeParse(await jsonBody(req));
    if(!parsed.success) throw new HTTPError(400, "Bad Form", parsed.error);
    if(typeof parsed.data.expiresAt === "number" && parsed.data.expiresAt <= Date.now()){
      throw new HTTPError(400, "expiresAt is in the past");
    }
    res.writeHead(201, { "Content-Type": "application/json" });
    res.end(JSON.stringify(store.create(parsed.data)));
  });

  router.delete("/:id", ({ res }, { params })=>{
    if(!store.revoke(params.id)) throw new HTTPError(404, "No such game token");
    rateLimiter.forget(params.id);
    res.writeHead(204);
    res.end();
  });

  return router;
}

// GET /v1/game-token/self - lets a game check the token it was given (and
// show which engine/expiry it has) without needing any other route.
export const gameTokenSelf: HTTPRequestHandler = ({ req, res })=>{
  const credential = getCredential(req);
  if(credential?.kind !== "game") throw new HTTPError(400, "Not a game token");
  const { name, engine, origin, expiresAt } = credential.token;
  const self: GameTokenSelf = { name, engine, origin, expiresAt };
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(self));
};
