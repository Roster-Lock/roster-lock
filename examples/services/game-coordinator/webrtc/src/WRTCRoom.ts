import { WebSocket } from "ws";
import { MessageBridge, waitForBridgeEvent } from "@roster-lock/utils";
import { HTTPError } from "./utils/errors";
import { z, ZodType } from "zod";

import { RoomConfig } from "./types";

type TimeoutID = ReturnType<typeof setTimeout>

const WAIT_TIMEOUT =  10 * 1000; 
const ROOMS = new Map<string, WebRTCRoom>();
export class WebRTCRoom {
  public users: Record<string, { publicKey: string, ws: WebSocket, bridge: MessageBridge, heartbeat: 0 | TimeoutID }> = {};
  private state: 'waiting' | 'connecting' | "failed" | 'finished' = 'waiting';
  public createTimestamp: number
  constructor(public config: RoomConfig, private singleHost = true){
    if(ROOMS.has(config.roomId)){
      throw new HTTPError(400, `Room ${config.roomId} already exists`);
    }
    this.createTimestamp = Date.now()
    ROOMS.set(config.roomId, this);
  }

  static createRoom(config: RoomConfig){
    return new WebRTCRoom(config);
  }

  static getRoom(roomId: string){
    return ROOMS.get(roomId);
  }

  public addUser(userPublicKey: string, ws: WebSocket){
    if(userPublicKey in this.users){
      throw new Error("Duplicate websocket");
    }
    const bridge = new MessageBridge((message)=>(ws.send(JSON.stringify(message))));
    ws.on("message", (message)=>{
      if(this.ended) return;
      this.heartBeat(userPublicKey);
      // A bad frame (non-JSON, not a bridge message, or one an event listener
      // rejects, e.g. an invalid "ice") must fail this room only - thrown out
      // of a ws listener, or left as an unhandled rejection, it would crash
      // the process and every other room.
      const fail = (e: unknown)=>this.removeRoom(
        "failed", `invalid signaling message: ${e instanceof Error ? e.message : String(e)}`
      );
      let parsed: unknown;
      try {
        // The `ws` library always delivers frames (text or binary) as a Buffer/ArrayBuffer,
        // never a JS string - `typeof message === "string"` is never true here.
        parsed = JSON.parse(message.toString());
      }catch(e){
        return fail(e);
      }
      // handleMessage is async: its throws arrive as a rejection, not here.
      bridge.handleMessage(parsed).catch(fail);
    })
    this.users[userPublicKey] = {
      publicKey: userPublicKey,
      ws,
      bridge,
      heartbeat: 0
    };

    this.heartBeat(userPublicKey)

    ws.on("close", ()=>{
      // removeRoom() closes every user's socket, which re-fires this handler
      // for sockets that are still registered - only a still-active room
      // (not already failed/finished) should ever call removeRoom here.
      if(this.state !== "waiting" && this.state !== "connecting") return;
      this.removeRoom("failed", "user disconnected early")
    })

    if(Object.keys(this.users).length < this.config.machines.length) return;

    this.startConnection();

  }

  private async startConnection(){
    try {
      await singleHostConect(this.users)
      this.removeRoom("finished", "success");

    }catch(e){
      // Rejections here aren't always Error instances (e.g. a request's error
      // response is relayed as a raw string) - keep the real reason instead
      // of silently collapsing it to "undefined".
      const reason = typeof e === "string" ? e : e instanceof Error ? e.message : "Unknown Error";
      this.removeRoom("failed", reason)
    }
  }

  private get ended(){
    return this.state === "failed" || this.state === "finished";
  }

  public heartBeat(userId: string){
    // A frame can still arrive after the room ended (removeRoom only starts
    // the socket close). Throwing here would escape the ws "message" listener
    // as an uncaught exception and kill the whole process - every room.
    if(this.ended) return;
    const user = this.users[userId];
    if(!user) throw new Error("Missing User")
    clearTimeout(user.heartbeat);
    user.heartbeat = setTimeout(()=>(this.removeRoom("failed", "failed heartbeat")), WAIT_TIMEOUT)
  }

  public removeRoom(newState: "failed" | "finished", reason: string){
    // The first ending wins. Others race it routinely: a user disconnects,
    // removeRoom("failed") runs, then the in-flight negotiation rejects and
    // startConnection's catch lands here again. Throwing there was an
    // unhandled rejection that crashed the coordinator.
    if(this.ended) return;
    this.state = newState;
    ROOMS.delete(this.config.roomId)
    if(newState === "failed"){
      console.warn(`Room ${this.config.roomId} failed: ${reason}`);
    }
    // Clients surface the close reason in their error, so say why. WebSocket
    // close reasons are capped at 123 bytes.
    const closeReason = Buffer.from(reason).subarray(0, 123).toString();
    for(const { ws, bridge, heartbeat } of Object.values(this.users)){
      clearTimeout(heartbeat);
      ws.close(1000, closeReason);
    }
  }
}

const IceMessageSchema: ZodType<{ ice: { candidate: string, mid: string }, user: string }> = z.object({
  ice: z.object({ candidate: z.string(), mid: z.string() }), user: z.string()
})

const CONNECT_TIMEOUT = 10 * 1000;
async function singleHostConect(users: WebRTCRoom["users"]){
  const host = await selectHost(users)
  host.bridge.sendEvent("host", true);
  for(const user of Object.values(users)){
    addIceListener(user)
  }

  await Promise.all(Object.values(users).map(async (other)=>{
    if(host.publicKey === other.publicKey) return;
    const hostConnected = waitForBridgeEvent(host.bridge, "connect-" + other.publicKey, CONNECT_TIMEOUT);
    const userConnected = waitForBridgeEvent(other.bridge, "connect-" + host.publicKey, CONNECT_TIMEOUT);
    // Both promises can time out and reject well before the `await
    // Promise.all([hostConnected, userConnected])` below ever attaches a
    // handler to them - and an unhandled rejection crashes the whole
    // process (killing every concurrent room), not just this one. Attaching
    // a no-op catch here just marks them "handled" for Node's tracker; the
    // real rejection still propagates through the awaited Promise.all.
    hostConnected.catch(()=>{});
    userConnected.catch(()=>{});
    const offer = await other.bridge.sendRequest("get-offer", { user: host.publicKey });
    const answer = await host.bridge.sendRequest("offer-for-answer", { user: other.publicKey, offer });
    await other.bridge.sendRequest("finish-answer", { user: host.publicKey, answer });

    await Promise.all([hostConnected, userConnected])
  }))

  async function selectHost(users: WebRTCRoom["users"]){
    const values = Object.values(users);
    const index = Math.floor(Math.random() * values.length)
    const user = values[index];
    if(!user) throw new Error("Failed to find random user");
    return user;
  }

  function addIceListener(user: WebRTCRoom["users"][string]){
    user.bridge.onEvent("ice", (message)=>{
      const casted = IceMessageSchema.safeParse(message);
      if(!casted.success){
        throw new Error("Invalid Ice Message");
      }
      const ice = casted.data;
      const target = users[ice.user];
      if(!target){
        throw new Error("Invalid User");
      }
      if(target.publicKey === user.publicKey){
        throw new Error("Can't send to self")
      }
      if(user.publicKey !== host.publicKey){
        if(target.publicKey !== host.publicKey){
          throw new Error("Non Host users can only send ice messages to host")
        }
      }
      target.bridge.sendEvent("ice", { user: user.publicKey, ice: ice.ice})
    })
  }
}

