import { SIGNATURE, MessageBridge, promiseWithResolvers } from "@roster-lock/utils";
import { ISimpleEventEmitter, createSimpleEmitter } from "@roster-lock/utils";
import { RelayRoomConfig, CurrentUser, Users } from "../types";
import { WebSocket } from "ws";

import { PeerConnection, DataChannel, cleanup as cleanupDataChannelLib } from "node-datachannel";
// Note: node-datachannel handles its own internal types, no .d.ts needed!

export type WebRTCPeer = {
  conn: PeerConnection,
  datachannel: DataChannel,
  bridge: MessageBridge,
}

export interface PeerRoom {
  users: Array<string>
  onAction: ISimpleEventEmitter<[userId: string, body: any]>
  broadcastAction(body: any): void
  // A peer's connection dropped (process died, network gone). Not fired for
  // our own close().
  onUserLeave: ISimpleEventEmitter<[userId: string]>
  // The room can't carry on (a data channel errored). Not fired after our own
  // close().
  onRoomInvalid: ISimpleEventEmitter<[reason: string]>
  // Releases the signaling socket and every WebRTC peer/datachannel, and shuts
  // down node-datachannel's native thread pool. Without this the process never
  // exits after the game ends - the open ws connection and the library's
  // background threads keep the event loop alive indefinitely.
  close(): void
}

type PrivateKey = Parameters<typeof SIGNATURE.ASYMMETRIC.createSignature>[0];

export async function prepareWebRTCRoom(
  relayRoomConfig: RelayRoomConfig,
  fullUsers: Users,
  user: CurrentUser,
  gameServer: URL | string,
){
  const users = fullUsers.map(u => u.publicKey);
  const timestamp = Date.now();
  const signature = await SIGNATURE.ASYMMETRIC.createSignature(user.keys.privateKey as PrivateKey, {
    service: "webrtc",
    roomId: relayRoomConfig.roomId,
    publicKey: user.keys.publicKey,
    timestamp: timestamp,
  })

  const wsURL = new URL(gameServer);
  wsURL.searchParams.set("room", relayRoomConfig.roomId)
  wsURL.searchParams.set("t", timestamp.toString());
  wsURL.searchParams.set("pk", user.keys.publicKey)
  wsURL.searchParams.set("sig", signature)

  const ws = new WebSocket(wsURL);
  const bridge = new MessageBridge((message)=>(ws.send(JSON.stringify(message))))
  ws.on("message", (data)=>{
    bridge.handleMessage(JSON.parse(data.toString()));
  });

  // If the socket closes/errors before negotiation finishes, any peer
  // connections setupWebRTCPeers has already half-negotiated would otherwise
  // be abandoned rather than closed. Give it an abort signal so it can tear
  // those down instead of leaking them.
  const abortController = new AbortController();

  // setupWebRTCPeers registers the bridge.onEvent/onRequest listeners that
  // must see every real signaling message - including the very first one,
  // since the coordinator can send "host"/"get-offer" the instant both users
  // connect. It must be wired up synchronously, right alongside the message
  // handler above, with nothing awaited in between - any delay here (e.g. a
  // grace period to "confirm" the connection first) creates a window where
  // a fast-arriving message finds no listener and is silently dropped,
  // permanently stalling the negotiation with no error.
  const negotiation = setupWebRTCPeers(bridge, users, user.keys.publicKey, abortController.signal);

  // If this attempt landed before the room existed on the coordinator (the
  // room-complete webhook hadn't arrived yet - or the connection just dies
  // for any other reason before negotiation finishes), the socket closes
  // with no real signaling ever happening. Race that against the actual
  // negotiation instead of hanging forever on a dead socket.
  const closedEarly = new Promise<never>((_, reject) => {
    // The abort reason is what the negotiation rejects with, so the
    // coordinator's close reason reaches the caller instead of a generic
    // "aborted".
    ws.on("close", (code, reason) => {
      const error = new Error(
        `Signaling socket closed before WebRTC negotiation finished: code=${code} reason=${reason.toString() || "(none)"}`
      );
      abortController.abort(error);
      reject(error);
    });
    ws.on("error", (e) => {
      abortController.abort(e);
      reject(e);
    });
  });

  const { isHost, peers } = await Promise.race([negotiation, closedEarly]);
  if(isHost){
    return new HostPeerRoom(user.keys.publicKey, users, peers, ws);
  } else {
    return new ClientPeerRoom(user.keys.publicKey, users, peers, ws);
  }
}


const DATA_CHANNEL_NAME = "Headless Game Example";

// DEBUG_WEBRTC=1 logs each signaling/ICE step, for when negotiation stalls.
const debugWebRTC = process.env.DEBUG_WEBRTC
  ? (...args: Array<unknown>) => console.log("[webrtc]", ...args)
  : () => {};
const short = (user: string) => user.slice(0, 12);
const DATA_CHANNEL_ID = 0;

type WebRTCResult = {
  isHost: boolean,
  peers: Record<string, {
    conn: PeerConnection,
    datachannel: DataChannel,
    getLocalDescription: ()=>Promise<string>,
    hasRemoteDescription: ()=>boolean,
  }>
};

// The server sends a "host" event only to the selected host, and drives
// offer/answer requests asynchronously over the bridge - peers aren't known
// synchronously, so this must wait for the signaling to actually resolve a
// role and its full peer set before HostPeerRoom/ClientPeerRoom is built.
function setupWebRTCPeers(
  bridge: MessageBridge, allowedUsers: Array<string>, self: string, signal: AbortSignal
): Promise<WebRTCResult> {
  const { promise, resolve, reject } = promiseWithResolvers<WebRTCResult>();
  let isHost = false;
  let resolved = false;
  const expectedOtherUsers = allowedUsers.filter(u => u !== self).length;
  const connections: Record<string, {
    conn: PeerConnection,
    datachannel: DataChannel,
    getLocalDescription: ()=>Promise<string>,
    hasRemoteDescription: ()=>boolean,
  }> = {};

  // node-datachannel uses strings for candidates, not complex objects
  const bufferedIce: Record<string, Array<{ candidate: string, mid: string }>> = {};
  // A peer connection object exists as soon as an offer/answer is exchanged,
  // well before the underlying data channel has actually finished its
  // ICE/DTLS handshake - resolving on connection-object count alone let
  // callers start sending (e.g. Game.create's commit-reveal) before the
  // channel could accept messages. Only count peers whose channel is open.
  const openedUsers = new Set<string>();

  const pendingPeers: Record<string, {
    pc: PeerConnection,
    getLocalDescription: ()=>Promise<string>,
    hasRemoteDescription: ()=>boolean,
  }> = {};

  // Once negotiation settles (resolved or aborted) these signaling listeners
  // have nothing left to do - drop them so a lingering signaling socket
  // can't keep driving peer creation/ICE handling after the room has moved
  // on to actually playing the game.
  const unsubs: Array<() => void> = [];
  function cleanupListeners(){
    for(const unsub of unsubs) unsub();
  }

  function maybeResolve(){
    if(resolved) return;
    // Host needs a peer for every other user; a client only ever gets one
    // (the host), created as soon as the server's "get-offer" request lands.
    const needed = isHost ? expectedOtherUsers : 1;
    if(openedUsers.size < needed) return;
    resolved = true;
    cleanupListeners();
    resolve({ isHost, peers: connections });
  }

  // Tears down whatever peer connections got created before negotiation
  // finished - otherwise a signaling failure mid-negotiation would leak
  // them (and their native ICE/DTLS threads) forever, since nothing else
  // ever gets a reference to them.
  function abortPeers(){
    if(resolved) return;
    resolved = true;
    cleanupListeners();
    for(const pending of Object.values(pendingPeers)) pending.pc.close();
    for(const conn of Object.values(connections)){
      conn.datachannel.close();
      conn.conn.close();
    }
    reject(signal.reason instanceof Error ? signal.reason : new Error("WebRTC negotiation aborted"));
  }
  if(signal.aborted){
    abortPeers();
  } else {
    signal.addEventListener("abort", abortPeers, { once: true });
  }

  unsubs.push(bridge.onEvent("host", () => {
    debugWebRTC("selected as host");
    isHost = true;
    maybeResolve();
  }));

  unsubs.push(bridge.onEvent("ice", (message) => {
    const peer = connections[message.user];
    debugWebRTC(`remote ice from ${short(message.user)}: ${message.ice.candidate}`);
    if (!peer || !peer.hasRemoteDescription()) {
      bufferedIce[message.user] = bufferedIce[message.user] || [];
      bufferedIce[message.user].push(message.ice);
      return;
    }
    peer.conn.addRemoteCandidate(message.ice.candidate, message.ice.mid);
  }));

  unsubs.push(bridge.onRequest("get-offer", async (message: { user: string }) => {
    debugWebRTC(`get-offer for ${short(message.user)}`);
    const pc = createPeerConnection(message.user);
    // No remote description yet, so creating the data channel here is what
    // triggers auto-negotiation to generate our local *offer*.
    const peer = attachDataChannel(message.user, pc);
    // In node-datachannel, this returns the string directly
    return peer.getLocalDescription();
  }));

  unsubs.push(bridge.onRequest("offer-for-answer", async (message: { user: string, offer: string }) => {
    debugWebRTC(`offer-for-answer from ${short(message.user)}`);
    const pc = createPeerConnection(message.user);
    // Must set the remote offer *before* creating the data channel: node-datachannel
    // auto-negotiates as soon as a channel is added, and does so as a fresh offer
    // unless a pending remote offer already exists - creating the channel first (as
    // both sides used to) makes both peers generate their own offer ("glare"),
    // which showed up as an ICE role conflict and a DTLS handshake that never
    // completed. Setting the remote description first makes this side correctly
    // generate an *answer* instead.
    pc.setRemoteDescription(message.offer, "offer");
    const peer = attachDataChannel(message.user, pc);
    flushIce(message.user);
    return peer.getLocalDescription();
  }));

  unsubs.push(bridge.onRequest("finish-answer", async (message: { user: string, answer: string }) => {
    debugWebRTC(`finish-answer from ${short(message.user)}`);
    const peer = connections[message.user];
    if (!peer) throw new Error("Connection doesn't exist");
    peer.conn.setRemoteDescription(message.answer, "answer");
    flushIce(message.user);
    return true;
  }));

  return promise;

  function createPeerConnection(user: string) {
    if (user in connections || user in pendingPeers) throw new Error("Connection already exists");
    if (!allowedUsers.includes(user)) throw new Error("User not allowed");

    // Configuration is standard
    const pc = new PeerConnection(user, {
      iceServers: ["stun:stun.l.google.com:19302"],
      bindAddress: "0.0.0.0",
    });
    // node-datachannel synchronously negotiates and fires the local
    // description as soon as createDataChannel() is called (auto-negotiation),
    // with no replay for listeners registered afterward - so onLocalDescription
    // must be wired up before createDataChannel(), not after.
    let localDescription: string | null = null;
    const listeners: Array<(localDescription: string)=>any> = [];
    pc.onLocalDescription((description) => {
      localDescription = description;
      while(listeners.length > 0){
        const listener = listeners.pop();
        if(listener) listener(description);
      }
    });

    pc.onStateChange((state) => debugWebRTC(`pc ${short(user)} state: ${state}`));
    pc.onIceStateChange((state) => debugWebRTC(`pc ${short(user)} ice: ${state}`));
    pc.onGatheringStateChange((state) => debugWebRTC(`pc ${short(user)} gathering: ${state}`));
    pc.onLocalCandidate((candidate, mid) => {
      debugWebRTC(`local ice for ${short(user)}: ${candidate}`);
      bridge.sendEvent("ice", { ice: { candidate, mid }, user });
    });

    const peer = {
      pc,
      getLocalDescription: async (): Promise<string> => {
        if (localDescription) return localDescription;
        return new Promise<string>((resolve) => {
          listeners.push(resolve);
        });
      },
      hasRemoteDescription: () => {
        try {
          return pc.remoteDescription() !== null;
        }catch(e){
          return false;
        }
      }
    };
    pendingPeers[user] = peer;
    return pc;
  }

  // Creating the data channel is what triggers node-datachannel's
  // auto-negotiation - callers must set a remote offer first (if answering)
  // before calling this, or it'll generate a competing offer instead of an answer.
  function attachDataChannel(user: string, pc: PeerConnection) {
    const pending = pendingPeers[user];
    delete pendingPeers[user];

    const dc = pc.createDataChannel(DATA_CHANNEL_NAME, {
      negotiated: true,
      id: DATA_CHANNEL_ID
    });

    dc.onOpen(() => {
      debugWebRTC(`data channel to ${short(user)} open`);
      bridge.sendEvent("connect-" + user, true);
      openedUsers.add(user);
      maybeResolve();
    });

    connections[user] = {
      conn: pc,
      datachannel: dc,
      getLocalDescription: pending.getLocalDescription,
      hasRemoteDescription: pending.hasRemoteDescription,
    };
    return connections[user];
  }

  function flushIce(user: string) {
    const peer = connections[user];
    if (!peer) return;
    for (const ice of bufferedIce[user] || []) {
      peer.conn.addRemoteCandidate(ice.candidate, ice.mid);
    }
    bufferedIce[user] = [];
  }
}

class ClientPeerRoom implements PeerRoom {
  public hostPeer: WebRTCPeer;
  private closed = false;
  private leftUsers = new Set<string>();
  constructor(
    public self: string,
    public users: Array<string>,
    peers: Record<string, Omit<WebRTCPeer, "bridge">>,
    private ws: WebSocket,
  ){
    const [hostId, hostPeer] = Object.entries(peers)[0] ?? [];
    if(!hostId || !hostPeer) throw new Error("Host not found");
    this.hostPeer = { ...hostPeer, bridge: new WebRTCBridge(hostPeer) };
    this.hostPeer.bridge.onEvent("action", (message: { userId: string, body: any })=>{
      this.onAction.emit(message.userId, message.body);
    });
    // The host relays other clients' disconnects, since we only have a channel
    // to the host.
    this.hostPeer.bridge.onEvent("user-left", (message: { userId: string })=>{
      this.markLeft(message.userId);
    });
    onPeerLost(hostPeer, ()=>this.markLeft(hostId));
    onPeerError(hostPeer, (reason)=>this.markInvalid(`connection to host: ${reason}`));
  }

  onAction = createSimpleEmitter<[userId: string, body: any]>()
  onUserLeave = createSimpleEmitter<[userId: string]>()
  onRoomInvalid = createSimpleEmitter<[reason: string]>()
  private markInvalid(reason: string){
    if(this.closed) return;
    this.onRoomInvalid.emit(reason);
  }
  private markLeft(userId: string){
    if(this.closed || this.leftUsers.has(userId)) return;
    this.leftUsers.add(userId);
    this.onUserLeave.emit(userId);
  }
  broadcastAction(body: any){
    this.hostPeer.bridge.sendEvent("action", body);
  }
  close(){
    this.closed = true;
    closePeer(this.hostPeer);
    closeSignalingSocket(this.ws);
    cleanupDataChannelLib();
  }
}

class HostPeerRoom implements PeerRoom {
  public clientPeers: Record<string, WebRTCPeer>;
  private closed = false;
  private leftUsers = new Set<string>();
  constructor(
    public self: string,
    public users: Array<string>,
    peers: Record<string, Omit<WebRTCPeer, "bridge">>,
    private ws: WebSocket,
  ){
    this.clientPeers = {};
    for(const [userId, peer] of Object.entries(peers)){
      if(userId === self) continue;
      const bridge = new WebRTCBridge(peer);
      this.clientPeers[userId] = { ...peer, bridge };
      bridge.onEvent("action", (body: any)=>{
        this.broadcastExternalMessage({ userId, body });
      });
      onPeerLost(peer, ()=>this.markLeft(userId));
      onPeerError(peer, (reason)=>this.markInvalid(`connection to ${userId}: ${reason}`));
    }
  }
  onAction = createSimpleEmitter<[userId: string, body: any]>()
  onUserLeave = createSimpleEmitter<[userId: string]>()
  onRoomInvalid = createSimpleEmitter<[reason: string]>()
  private markInvalid(reason: string){
    if(this.closed) return;
    this.onRoomInvalid.emit(reason);
  }
  private markLeft(userId: string){
    if(this.closed || this.leftUsers.has(userId)) return;
    this.leftUsers.add(userId);
    this.onUserLeave.emit(userId);
    for(const [otherId, peer] of Object.entries(this.clientPeers)){
      if(otherId === userId || this.leftUsers.has(otherId)) continue;
      peer.bridge.sendEvent("user-left", { userId });
    }
  }
  broadcastAction(body: any){
    this.broadcastExternalMessage({ userId: this.self, body });
  }
  private broadcastExternalMessage(message: { userId: string, body: any }){
    this.onAction.emit(message.userId, message.body);
    for(const [userId, peer] of Object.entries(this.clientPeers)){
      if(this.leftUsers.has(userId)) continue;
      peer.bridge.sendEvent("action", message);
    }
  }
  close(){
    this.closed = true;
    for(const peer of Object.values(this.clientPeers)){
      closePeer(peer);
    }
    closeSignalingSocket(this.ws);
    cleanupDataChannelLib();
  }
}

// Fires once when the remote side is gone: its data channel closed, or the
// connection failed outright. "disconnected" is skipped on purpose - it can be
// a brief blip that recovers, and moves on to "failed" when it doesn't.
function onPeerLost(peer: Omit<WebRTCPeer, "bridge">, cb: () => void){
  let fired = false;
  const fire = () => {
    if(fired) return;
    fired = true;
    cb();
  };
  peer.datachannel.onClosed(fire);
  peer.conn.onStateChange((state) => {
    if(state === "failed" || state === "closed") fire();
  });
}

function onPeerError(peer: Omit<WebRTCPeer, "bridge">, cb: (reason: string) => void){
  peer.datachannel.onError((err) => cb(err));
}

function closePeer(peer: Omit<WebRTCPeer, "bridge">){
  peer.datachannel.close();
  peer.conn.close();
}

function closeSignalingSocket(ws: WebSocket){
  if(ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING){
    ws.close();
  }
}

class WebRTCBridge extends MessageBridge {
  constructor(private peer: Omit<WebRTCPeer, "bridge">){
    super((message)=>(peer.datachannel.sendMessage(JSON.stringify(message))));
    peer.datachannel.onMessage((message)=>{
      try {
        const payload = JSON.parse(message.toString());
        this.handleMessage(payload);
      } catch (e) {
        console.error("Failed to parse WebRTC message", e);
      }
    })
  }
}
