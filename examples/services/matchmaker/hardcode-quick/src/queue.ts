// Imports stay at the top: compiled to CommonJS they run in file order, and
// COORDINATOR_API_KEY below needs SIGNATURE at load time.
import { RingDeque, SIGNATURE } from '@roster-lock/utils';
import { ROOM_WEBHOOK_KEY } from '@roster-lock/room-utils';
import { CreateRoomBody } from './types';
import { getSignatureKeys } from './globals/signature-keys';


function getEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not defined`);
  return value;
}

const PUBLIC_RELAY_SERVER_URL = getEnv("PUBLIC_RELAY_SERVER_URL");
const RELAY_SERVER_URL = getEnv("RELAY_SERVER_URL");
// The game coordinator this matchmaker delegates every room to, named in
// each signed create-room call (the relay doesn't register coordinators).
// GAME_COORDINATOR_URL is its relay-reachable address; COORDINATOR_API_KEY
// the api key it shares with this matchmaker - the relay never gets it, only
// a per-room key derived from it (see roomCoordinator).
const GAME_COORDINATOR_URL = getEnv("GAME_COORDINATOR_URL");
const COORDINATOR_API_KEY = SIGNATURE.SYMMETRIC.checkKey(process.env.COORDINATOR_API_KEY, {
  name: "COORDINATOR_API_KEY", production: process.env.NODE_ENV === "production",
});

async function roomCoordinator(match: MatchInfo){
  const webhookKeyNonce = ROOM_WEBHOOK_KEY.generateNonce();
  return {
    successWebhookUrl: `${GAME_COORDINATOR_URL}/webhook/room-complete`,
    failureWebhookUrl: `${GAME_COORDINATOR_URL}/webhook/room-failure`,
    webhookKey: await ROOM_WEBHOOK_KEY.derive(COORDINATOR_API_KEY, {
      nonce: webhookKeyNonce, rosterConfigHash: match.rosterConfigHash, machines: match.machines,
    }),
    webhookKeyNonce,
  };
}



type User = {
  machineId: string;
  publicKey: string;
  displayName: string;
  playerCount: number;
}

export type QueuedUser = (
  & Omit<User, "playerCount">
  & {
    rosterConfigHash: string;
    rosterConfig: any;
  }
);

type StoredUser = (
  & QueuedUser
  & {
    timestamp: number;
    timeout: NodeJS.Timeout;
  }
);

type MatchInfo = {
  machines: Array<User>;
  rosterConfig: any;
  rosterConfigHash: string;
};

type Match = {
  matchId: string;
  machines: Array<User>;
  rosterConfig: any;
  rosterConfigHash: string;
  roomStatus: (
    | { success: true, roomId: string, url: string }
    | { success: false, reason: string }
  )
  timeout: NodeJS.Timeout;
};

type RosterHash = string;
export class MatchmakingQueue {
  public totalUsers = 0;
  private queue: Map<RosterHash, RingDeque<StoredUser>> = new Map();
  private matches: Map<RosterHash, Array<Match>> = new Map();


  getUserQueue(hash: RosterHash) {
    const list = this.queue.get(hash);
    if(list) return list;
    const newList = new RingDeque<StoredUser>();
    this.queue.set(hash, newList);
    return newList;
  }

  join(user: QueuedUser) {
    // Requeuing means any earlier match this machine was in is over; drop it
    // so /status doesn't hand back the finished room.
    this.forgetMatchesOf(user.publicKey, user.rosterConfigHash);
    const list = this.getUserQueue(user.rosterConfigHash);
    for(const node of list) {
      if(node.publicKey === user.publicKey) {
        throw new Error("User already in queue");
      }
    }
    const storedUser = {
      ...user,
      timestamp: Date.now(),
      timeout: setTimeout(() => {
        this.leave(user.publicKey, user.rosterConfigHash);
      }, 60 * 1000)
    };
    list.push(storedUser);
    this.totalUsers++;
    Promise.resolve().then(async ()=>{
      await this.tryToMakeMatch(user.rosterConfigHash);
    });
    return storedUser;
  }

  checkForMatch(publicKey: string, rosterConfigHash: RosterHash) {
    const list = this.getUserQueue(rosterConfigHash);
    for(const match of this.matches.get(rosterConfigHash) ?? []) {
      for(const machine of match.machines) {
        if(machine.publicKey === publicKey) {
          clearTimeout(match.timeout);
          match.timeout = setTimeout(() => {
            this.staleMatch(rosterConfigHash, match.matchId);
          }, 60 * 1000);
          return match.roomStatus;
        }
      }
    }
    for(const node of list) {
      if(node.publicKey === publicKey) {
        clearTimeout(node.timeout);
        node.timeout = setTimeout(() => {
          this.leave(publicKey, rosterConfigHash);
        }, 60 * 1000);
        return null;
      }
    }
    return null;
  }

  leave(publicKey: string, rosterConfigHash: RosterHash) {
    const list = this.getUserQueue(rosterConfigHash);
    let index = 0;
    for(const node of list) {
      if(node.publicKey !== publicKey) {
        index++;
        continue;
      }
      list.removeAt(index);
      clearTimeout(node.timeout);
      this.totalUsers--;
      return true;
    }
    return false;
  }

  async tryToMakeMatch(hash: RosterHash) {
    const list = this.queue.get(hash);
    if (!list || list.length < 2) {
      return null;
    }
    const user1 = list.shift()!;
    const user2 = list.shift()!;
    this.totalUsers -= 2;
    const match = {
      machines: [user1, user2].map(u => ({
        machineId: u.machineId,
        publicKey: u.publicKey,
        displayName: u.displayName,
        playerCount: 1,
      })),
      rosterConfig: user1.rosterConfig,
      rosterConfigHash: user1.rosterConfigHash
    };
    try {
      const room = await createMatch(match);

      const matchObj: Match = {
        ...match,
        matchId: crypto.randomUUID(),
        roomStatus: {
          success: true as true,
          roomId: room.roomId,
          url: PUBLIC_RELAY_SERVER_URL
        },
        timeout: setTimeout(() => {
          this.staleMatch(hash, matchObj.matchId);
        }, 60 * 1000)
      };
      const matchList = this.matches.get(hash) || [];
      matchList.push(matchObj);
      this.matches.set(hash, matchList);
      return matchObj;
    }catch(e){
      console.log("Failed To Create Match", e);
      const matchObj = {
        ...match,
        matchId: crypto.randomUUID(),
        roomStatus: {
          success: false as false,
          reason: (e as Error).message
        },
        timeout: setTimeout(() => {
          this.staleMatch(hash, matchObj.matchId);
        }, 60 * 1000)
      };
      const matchList = this.matches.get(hash) || [];
      matchList.push(matchObj);
      this.matches.set(hash, matchList);
      return matchObj;
    }
  }

  private forgetMatchesOf(publicKey: string, rosterHash: RosterHash) {
    const matchList = this.matches.get(rosterHash);
    if(!matchList) return;
    const kept = matchList.filter(match => {
      if(!match.machines.some(m => m.publicKey === publicKey)) return true;
      clearTimeout(match.timeout);
      return false;
    });
    this.matches.set(rosterHash, kept);
  }

  async staleMatch(rosterHash: string, matchId: string) {
    let index = 0;
    for(const match of (this.matches.get(rosterHash) || [])){
      if(match.matchId !== matchId) {
        index++;
        continue;
      }
      this.matches.get(rosterHash)!.splice(index, 1);
      return true;
    }
    return false;
  }
}




type PrivateKey = Parameters<typeof SIGNATURE.ASYMMETRIC.createSignature>[0];

async function createMatch(match: MatchInfo){
  const { publicKey, secretKey } = await getSignatureKeys();
  const coordinator = await roomCoordinator(match);
  const signiture = await SIGNATURE.ASYMMETRIC.createSignature(secretKey as PrivateKey, {
    service: 'create-room',
    publicKey: publicKey,
    rosterConfigHash: match.rosterConfigHash,
    machines: match.machines,
    coordinator,
  });


  const relayRoomResponse = await fetch(`${RELAY_SERVER_URL}/api/v1/room`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...match,
      coordinator,
      publicKey: publicKey,
      signature: signiture,
    } satisfies CreateRoomBody)
  });

  if (!relayRoomResponse.ok) {
    // If relay room creation fails, we should clean up the game session
    // For now, just log the error
    console.error(`Failed to create relay room: ${relayRoomResponse.statusText}`);
    throw new Error(`Failed to create relay room: ${relayRoomResponse.statusText}`);
  }

  const relayRoom = await relayRoomResponse.json() as { roomId: string };
  console.log(`Relay room created: ${relayRoom.roomId}`);
  return relayRoom;
}
