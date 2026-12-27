import { SIGNATURE, MessageBridge, promiseWithResolvers, ISimpleEventEmitter, createSimpleEmitter } from "@roster-lock/utils";
import { CurrentUser, MatchInfo, RoomUser } from "../context/GameSessionContext";

// Browser port of game-headless/src/steps/3-game/datachannel-room.ts. Same
// signaling protocol/state machine (host/ice/get-offer/offer-for-answer/
// finish-answer over a MessageBridge on a signaling WebSocket) - only the
// transport primitives change, since node-datachannel and `ws` are Node-only:
// native RTCPeerConnection/RTCDataChannel/WebSocket instead. The other big
// difference is negotiation itself - node-datachannel auto-negotiates and
// hands back a local description via a callback as soon as a data channel is
// created; browsers require an explicit createOffer/createAnswer +
// setLocalDescription instead, so those calls are driven directly in the
// bridge request handlers below rather than through a callback.

export type WebRTCPeer = {
  conn: RTCPeerConnection;
  datachannel: RTCDataChannel;
  bridge: MessageBridge;
};

export interface PeerRoom {
  users: Array<string>;
  onAction: ISimpleEventEmitter<[userId: string, body: any]>;
  broadcastAction(body: any): void;
  // A peer's connection dropped (tab closed, network gone). Not fired for our
  // own close().
  onUserLeave: ISimpleEventEmitter<[userId: string]>
  // The room can't carry on (a data channel errored). Not fired after our own
  // close().
  onRoomInvalid: ISimpleEventEmitter<[reason: string]>;
  close(): void;
}

type PrivateKey = Parameters<typeof SIGNATURE.ASYMMETRIC.createSignature>[0];

const ICE_SERVERS: Array<RTCIceServer> = [{ urls: "stun:stun.l.google.com:19302" }];
const DATA_CHANNEL_NAME = "Match Lock PWA";
const DATA_CHANNEL_ID = 0;

export async function prepareWebRTCRoom(
  relayRoomConfig: MatchInfo,
  fullUsers: Array<RoomUser>,
  user: CurrentUser,
  gameCoordinatorUrl: string,
): Promise<PeerRoom> {
  const users = fullUsers.map((u) => u.publicKey);
  const timestamp = Date.now();
  const signature = await SIGNATURE.ASYMMETRIC.createSignature(user.keys.privateKey as PrivateKey, {
    service: "webrtc",
    roomId: relayRoomConfig.roomId,
    publicKey: user.keys.publicKey,
    timestamp,
  });

  // WebRTC peer signaling is handled by the game coordinator (game-headless's
  // GAME_SERVER, .../signaling), not the relay room relayRoomConfig.url points
  // at - the relay room is only used for the sync-dl step.
  const wsURL = new URL(gameCoordinatorUrl);
  wsURL.protocol = wsURL.protocol === "https:" ? "wss:" : "ws:";
  wsURL.pathname = "/signaling";
  wsURL.searchParams.set("room", relayRoomConfig.roomId);
  wsURL.searchParams.set("t", timestamp.toString());
  wsURL.searchParams.set("pk", user.keys.publicKey);
  wsURL.searchParams.set("sig", signature);

  const ws = new WebSocket(wsURL);
  const bridge = new MessageBridge((message) => ws.send(JSON.stringify(message)));
  ws.addEventListener("message", (event) => {
    bridge.handleMessage(JSON.parse(event.data));
  });

  // If the socket closes/errors before negotiation finishes, any peer
  // connections setupWebRTCPeers has already half-negotiated would otherwise
  // be abandoned rather than closed. Give it an abort signal so it can tear
  // those down instead of leaking them.
  const abortController = new AbortController();
  const diagnostics: NegotiationDiagnostics = { gatheredNoCandidates: false };

  // setupWebRTCPeers registers the bridge.onEvent/onRequest listeners that
  // must see every real signaling message - including the very first one,
  // since the coordinator can send "host"/"get-offer" the instant both users
  // connect. It must be wired up synchronously, right alongside the message
  // handler above, with nothing awaited in between - any delay here creates a
  // window where a fast-arriving message finds no listener and is silently
  // dropped, permanently stalling the negotiation with no error.
  const negotiation = setupWebRTCPeers(bridge, users, user.keys.publicKey, abortController.signal, diagnostics);

  const closedEarly = new Promise<never>((_, reject) => {
    // The abort reason is what the negotiation rejects with, so the
    // coordinator's close reason (e.g. "Nonexistant Room") reaches the UI
    // instead of a generic "aborted".
    ws.addEventListener("close", (event) => {
      // A "Timeout" close after we gathered no ICE candidates is this
      // browser's fault, not the coordinator's - say so in the error itself,
      // since the console warning below is easy to miss.
      const hint = diagnostics.gatheredNoCandidates ? ` - ${NO_CANDIDATES_HINT}` : "";
      const error = new Error(
        `Signaling socket closed before WebRTC negotiation finished: code=${event.code} reason=${event.reason || "(none)"}${hint}`
      );
      abortController.abort(error);
      reject(error);
    });
    ws.addEventListener("error", () => {
      const error = new Error("Signaling socket error before WebRTC negotiation finished");
      abortController.abort(error);
      reject(error);
    });
  });

  const { isHost, peers } = await Promise.race([negotiation, closedEarly]);
  if (isHost) {
    return new HostPeerRoom(user.keys.publicKey, users, peers, ws);
  } else {
    return new ClientPeerRoom(user.keys.publicKey, users, peers, ws);
  }
}

type ConnectedPeer = {
  conn: RTCPeerConnection;
  datachannel: RTCDataChannel;
};

type NegotiationDiagnostics = {
  gatheredNoCandidates: boolean;
};

// Firefox (without a camera/mic grant) only offers its "default" address,
// found by routing a UDP socket to 8.8.8.8 - IPv4 only. With no IPv4 default
// route (e.g. an IPv6-only DHCP lease) that fails and it gathers nothing at
// all, while Chrome still connects over IPv6. Snap Firefox additionally needs
// the network-observe plug to see any interfaces.
const NO_CANDIDATES_HINT =
  "this browser gathered no ICE candidates, so no peer can reach it. " +
  "Check for an extension or policy blocking WebRTC (local IP / non-proxied UDP). " +
  "Firefox also needs an IPv4 default route (check `ip -4 route show default`), and " +
  "Ubuntu's snap Firefox needs `sudo snap connect firefox:network-observe`.";

type WebRTCResult = {
  isHost: boolean;
  peers: Record<string, ConnectedPeer>;
};

// The server sends a "host" event only to the selected host, and drives
// offer/answer requests asynchronously over the bridge - peers aren't known
// synchronously, so this must wait for the signaling to actually resolve a
// role and its full peer set before HostPeerRoom/ClientPeerRoom is built.
function setupWebRTCPeers(
  bridge: MessageBridge, allowedUsers: Array<string>, self: string, signal: AbortSignal,
  diagnostics: NegotiationDiagnostics,
): Promise<WebRTCResult> {
  const { promise, resolve, reject } = promiseWithResolvers<WebRTCResult>();
  let isHost = false;
  let resolved = false;
  const expectedOtherUsers = allowedUsers.filter(u => u !== self).length;
  const connections: Record<string, ConnectedPeer> = {};

  const bufferedIce: Record<string, Array<{ candidate: string, mid: string | null }>> = {};
  // A peer connection object exists as soon as an offer/answer is exchanged,
  // well before the underlying data channel has actually finished its
  // ICE/DTLS handshake - resolving on connection-object count alone would let
  // callers start sending before the channel could accept messages. Only
  // count peers whose channel is open.
  const openedUsers = new Set<string>();

  // Tracked only so an aborted negotiation can close half-built connections
  // that never made it into `connections`.
  const pendingPeers: Record<string, RTCPeerConnection> = {};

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

  function abortPeers(){
    if(resolved) return;
    resolved = true;
    cleanupListeners();
    for(const pc of Object.values(pendingPeers)) pc.close();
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
    isHost = true;
    maybeResolve();
  }));

  unsubs.push(bridge.onEvent("ice", (message: { user: string, ice: { candidate: string, mid: string | null } }) => {
    const peer = connections[message.user];
    if (!peer || !peer.conn.remoteDescription) {
      bufferedIce[message.user] = bufferedIce[message.user] || [];
      bufferedIce[message.user].push(message.ice);
      return;
    }
    peer.conn.addIceCandidate({ candidate: message.ice.candidate, sdpMid: message.ice.mid });
  }));

  unsubs.push(bridge.onRequest("get-offer", async (message: { user: string }) => {
    const pc = createPeerConnection(message.user);
    // Data channel has to exist before createOffer() for it to show up in
    // the offer's SDP.
    attachDataChannel(message.user, pc);
    await pc.setLocalDescription(await pc.createOffer());
    return pc.localDescription!.sdp;
  }));

  unsubs.push(bridge.onRequest("offer-for-answer", async (message: { user: string, offer: string }) => {
    const pc = createPeerConnection(message.user);
    await pc.setRemoteDescription({ type: "offer", sdp: message.offer });
    attachDataChannel(message.user, pc);
    flushIce(message.user);
    await pc.setLocalDescription(await pc.createAnswer());
    return pc.localDescription!.sdp;
  }));

  unsubs.push(bridge.onRequest("finish-answer", async (message: { user: string, answer: string }) => {
    const peer = connections[message.user];
    if (!peer) throw new Error("Connection doesn't exist");
    await peer.conn.setRemoteDescription({ type: "answer", sdp: message.answer });
    flushIce(message.user);
    return true;
  }));

  return promise;

  function createPeerConnection(user: string) {
    if (user in connections || user in pendingPeers) throw new Error("Connection already exists");
    if (!allowedUsers.includes(user)) throw new Error("User not allowed");

    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    let candidateCount = 0;
    pc.addEventListener("icecandidate", (event) => {
      // Chrome also fires an empty-string candidate as an end-of-candidates
      // marker; it isn't a real address, so don't forward it.
      if (event.candidate && event.candidate.candidate) {
        candidateCount++;
        bridge.sendEvent("ice", {
          ice: { candidate: event.candidate.candidate, mid: event.candidate.sdpMid },
          user,
        });
      }
    });

    // Zero candidates means the peer can never connect, and the coordinator
    // just reports "Timeout" 10s later. Usual causes: a browser
    // extension/policy blocking WebRTC UDP (e.g. uBlock's "prevent WebRTC
    // from leaking local IP addresses"), or Ubuntu's snap Firefox without the
    // network-observe plug, which can't enumerate network interfaces at all.
    pc.addEventListener("icegatheringstatechange", () => {
      if (pc.iceGatheringState === "complete" && candidateCount === 0) {
        diagnostics.gatheredNoCandidates = true;
        console.warn(`[webrtc] ${NO_CANDIDATES_HINT}`);
      }
    });

    pendingPeers[user] = pc;
    return pc;
  }

  // Registers the connection synchronously (before any negotiation awaits),
  // so a fast-arriving "ice" event for this user during offer/answer
  // creation still finds a peer to buffer against.
  function attachDataChannel(user: string, pc: RTCPeerConnection): RTCDataChannel {
    delete pendingPeers[user];

    const dc = pc.createDataChannel(DATA_CHANNEL_NAME, {
      negotiated: true,
      id: DATA_CHANNEL_ID,
    });

    dc.addEventListener("open", () => {
      bridge.sendEvent("connect-" + user, true);
      openedUsers.add(user);
      maybeResolve();
    });

    connections[user] = { conn: pc, datachannel: dc };
    return dc;
  }

  function flushIce(user: string) {
    const peer = connections[user];
    if (!peer) return;
    for (const ice of bufferedIce[user] || []) {
      peer.conn.addIceCandidate({ candidate: ice.candidate, sdpMid: ice.mid });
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
    peers: Record<string, ConnectedPeer>,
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
    // Losing the host cuts us off from everyone, but the host is the one we
    // know has gone.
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
  }
}

class HostPeerRoom implements PeerRoom {
  public clientPeers: Record<string, WebRTCPeer>;
  private closed = false;
  private leftUsers = new Set<string>();
  constructor(
    public self: string,
    public users: Array<string>,
    peers: Record<string, ConnectedPeer>,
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
  }
}

// Fires once when the remote side is gone: its data channel closed, or the
// connection failed outright. "disconnected" is skipped on purpose - browsers
// report it for brief network blips that recover on their own, and move on to
// "failed" when they don't.
function onPeerLost(peer: Omit<WebRTCPeer, "bridge">, cb: () => void){
  let fired = false;
  const fire = () => {
    if(fired) return;
    fired = true;
    cb();
  };
  peer.datachannel.addEventListener("close", fire);
  peer.conn.addEventListener("connectionstatechange", () => {
    if(peer.conn.connectionState === "failed" || peer.conn.connectionState === "closed") fire();
  });
}

function describeChannelError(event: Event){
  const error = (event as RTCErrorEvent).error;
  return error?.message || "data channel error";
}

function onPeerError(peer: Omit<WebRTCPeer, "bridge">, cb: (reason: string) => void){
  peer.datachannel.addEventListener("error", (event) => cb(describeChannelError(event)));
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
    super((message)=>(peer.datachannel.send(JSON.stringify(message))));
    peer.datachannel.addEventListener("message", (event) => {
      try {
        const payload = JSON.parse(event.data);
        this.handleMessage(payload);
      } catch (e) {
        console.error("Failed to parse WebRTC message", e);
      }
    })
  }
}
