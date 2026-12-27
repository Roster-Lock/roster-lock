import { IncomingMessage, ServerResponse } from "http";

// The same CORS as relay-server-cf's api router (Hono's cors() defaults):
// any origin, and preflights answered here. Browser clients call the relay
// directly - a game PWA reads a room's machines (GET /room/:roomId/machines)
// and the admin client can be served from elsewhere.
const ALLOW_METHODS = "GET,HEAD,PUT,POST,DELETE,PATCH";

/** Sets the CORS headers; returns true if it answered a preflight and the request is done. */
export function handleCors(req: IncomingMessage, res: ServerResponse): boolean {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.method !== "OPTIONS" || !req.headers["access-control-request-method"]) return false;

  res.setHeader("Access-Control-Allow-Methods", ALLOW_METHODS);
  const requestedHeaders = req.headers["access-control-request-headers"];
  if (requestedHeaders) {
    res.setHeader("Access-Control-Allow-Headers", requestedHeaders);
    res.setHeader("Vary", "Access-Control-Request-Headers");
  }
  res.writeHead(204);
  res.end();
  return true;
}
