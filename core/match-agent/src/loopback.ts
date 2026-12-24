import { IncomingMessage } from "http";
import { GenericHandlerCallback } from "@roster-lock/utils";
import { HTTPError } from "./utils/http-router";

// match-agent only listens on loopback (see startServer), and this guards
// every route on top of that:
// - remote address: in case the server is ever bound wider by mistake.
// - Host header: a hostile domain that resolves to 127.0.0.1 (DNS
//   rebinding) reaches a loopback server just fine, but its requests still
//   carry its own name in Host.
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function isLoopbackAddress(address: string | undefined): boolean {
  if(!address) return false;
  if(address === "::1") return true;
  const v4 = address.startsWith("::ffff:") ? address.slice("::ffff:".length) : address;
  return v4.startsWith("127.");
}

export function isLoopbackHost(host: string | undefined): boolean {
  if(!host) return false;
  try {
    return LOOPBACK_HOSTNAMES.has(new URL(`http://${host}`).hostname);
  }catch{
    return false;
  }
}

export const loopbackOnly: GenericHandlerCallback<{ req: IncomingMessage }> = ({ req }, routeInfo, next)=>{
  if(!isLoopbackAddress(req.socket.remoteAddress)){
    throw new HTTPError(403, "match-agent only accepts connections from this computer");
  }
  if(!isLoopbackHost(req.headers.host)){
    throw new HTTPError(403, "Unexpected Host header");
  }
  next();
};

// startServer binds here rather than every interface.
export const LOOPBACK_BIND_HOST = "127.0.0.1";
