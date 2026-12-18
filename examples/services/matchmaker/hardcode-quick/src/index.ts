// A quick-match matchmaker for one hard-coded roster lock (LOCK_FILE). Games
// fetch the lock from GET /lock, join the queue with a signed request and
// poll /status; the first two machines waiting are put in a relay room whose
// game coordinator is GAME_COORDINATOR_URL.
import express, { Request, Response } from 'express';
import { readFileSync } from 'node:fs';
import cors from 'cors';
import { z, ZodType } from 'zod';
import { createShaFromJSON, SIGNATURE } from '@roster-lock/utils';
import { MatchmakingQueue, QueuedUser } from './queue';

type PublicKey = Parameters<typeof SIGNATURE.ASYMMETRIC.verifySignature>[0];

const app = express();
const PORT = process.env.PORT;
if (!PORT) throw new Error('PORT is not defined');

app.use(cors());
app.use(express.json());

const matchmakingQueue = new MatchmakingQueue();

const LOCK_FILE = process.env.LOCK_FILE;
if (!LOCK_FILE) throw new Error('LOCK_FILE is not defined');
const LOCK = JSON.parse(readFileSync(LOCK_FILE, 'utf8'));
const LOCK_HASH = createShaFromJSON(LOCK);
// How old a signed request's timestamp may be.
const MAX_REQUEST_AGE = 10 * 1000;

// The lock every match uses, and its hash (the queue key in /status).
app.get('/lock', async (_req: Request, res: Response) => {
  res.json({ lock: LOCK, rosterConfigHash: await LOCK_HASH });
});

// Health check
app.get('/health', (req: Request, res: Response) => {
  res.json({ status: 'ok', service: 'matchmaking-server' });
});

import { getSignatureKeys } from './globals/signature-keys';
app.get("/public-key", async (req: Request, res: Response) => {
  const { publicKey } = await getSignatureKeys();
  res.json({ publicKey });
});

// Get queue status
app.get('/queue/:hash', (req: Request, res: Response) => {
  const list = matchmakingQueue.getUserQueue(req.params.hash);
  res.json({
    queueLength: list.length,
    users: Array.from(list).map(u => ({ machineId: u.machineId, timestamp: u.timestamp }))
  });
});

// Join matchmaking queue
const joinBodySchema: ZodType<Omit<QueuedUser, "timestamp" | "rosterConfigHash" | "rosterConfig"> & { timestamp: number, signature: string }> = z.object({
  machineId: z.string(),
  displayName: z.string(),
  publicKey: z.string(),
  timestamp: z.number(),
  signature: z.string(),
}).strict();
app.post('/join', async (req: Request, res: Response) => {
  const uncastedBody = req.body;
  const casted = joinBodySchema.safeParse(uncastedBody);
  if(!casted.success){
    return res.status(400).json({ error: 'Invalid body' });
  }
  if(Date.now() - casted.data.timestamp > MAX_REQUEST_AGE){
    return res.status(400).json({ error: 'Timestamp is too old' });
  }
  const rosterHash = await LOCK_HASH;

  if(!await SIGNATURE.ASYMMETRIC.verifySignature(casted.data.publicKey as PublicKey, casted.data.signature, {
    service: 'join-queue',
    machineId: casted.data.machineId,
    displayName: casted.data.displayName,
    rosterHash: rosterHash,
    timestamp: casted.data.timestamp,
    publicKey: casted.data.publicKey,
  })){
    return res.status(401).json({ error: 'Invalid signature' });
  }
  const body = casted.data;

  // Add machine to queue
  const { signature: _signature, timestamp: _timestamp, ...user } = body;
  const queuedUser: QueuedUser = {
    ...user,
    rosterConfig: LOCK,
    rosterConfigHash: rosterHash,
  };

  let storedUser;
  try { storedUser = matchmakingQueue.join(queuedUser); }
  catch (e) { return res.status(409).json({ error: (e as Error).message }); }

  console.log(`Machine ${body.machineId} joined queue. Queue length: ${matchmakingQueue.totalUsers}`);


  // User is waiting
  res.json({
    status: 'waiting',
    position: matchmakingQueue.totalUsers,
    queuedAt: storedUser.timestamp
  });
});

app.get("/status/:rosterHash", async (req: Request, res: Response) => {
  const rosterHash = req.params.rosterHash;
  const publicKey = req.query.publicKey as string;
  const signature = req.query.signature as string;
  const timestamp = Number.parseInt(req.query.timestamp as string);
  if(!publicKey || !signature){
    return res.status(400).json({ error: 'publicKey and signature are required' });
  }
  if(Number.isNaN(timestamp)){
    return res.status(400).json({ error: 'Invalid timestamp' });
  }
  if(Date.now() - timestamp > MAX_REQUEST_AGE){
    return res.status(400).json({ error: 'Timestamp is too old' });
  }

  if(!await SIGNATURE.ASYMMETRIC.verifySignature(publicKey as PublicKey, signature, {
    service: 'queue-status',
    rosterConfigHash: rosterHash,
    timestamp: timestamp,
    publicKey: publicKey,
  })){
    return res.status(401).json({ error: 'Invalid signature' });
  }

  const match = matchmakingQueue.checkForMatch(publicKey, rosterHash);
  if(!match){
    return res.json({ status: 'waiting' });
  }
  if(!match.success){
    return res.status(500).json(match);
  }
  res.json({ status: 'matched', roomId: match.roomId, url: match.url });
});

// Leave matchmaking queue
const leaveBodySchema: ZodType<{ rosterConfigHash: string; publicKey: string; signature: string }> = z.object({
  rosterConfigHash: z.string(),
  publicKey: z.string(),
  signature: z.string(),
}).strict();
app.post('/leave', async (req: Request, res: Response) => {
  const bodyUncasted = req.body;
  const casted = leaveBodySchema.safeParse(bodyUncasted);
  if(!casted.success){
    return res.status(400).json({ error: 'Invalid body' });
  }

  if(!await SIGNATURE.ASYMMETRIC.verifySignature(casted.data.publicKey as PublicKey, casted.data.signature, {
    service: 'leave-queue',
    rosterConfigHash: casted.data.rosterConfigHash,
    publicKey: casted.data.publicKey,
  })){
    return res.status(401).json({ error: 'Invalid signature' });
  }

  const left = matchmakingQueue.leave(casted.data.publicKey, casted.data.rosterConfigHash);

  res.json({ wasInQueue: left });
});

// With RELAY_ADMIN_USERNAME/PASSWORD set, the matchmaker registers its own
// public key with the relay at startup (as MATCHMAKER_NAME, or a name from
// its key); otherwise an admin registers it (GET /public-key).
async function registerWithRelay(){
  const RELAY_SERVER_URL = process.env.RELAY_SERVER_URL;
  if(!RELAY_SERVER_URL) throw new Error('RELAY_SERVER_URL is not defined');
  const username = process.env.RELAY_ADMIN_USERNAME, password = process.env.RELAY_ADMIN_PASSWORD;
  if(!username || !password) return;
  const { publicKey } = await getSignatureKeys();
  const login = await fetch(`${RELAY_SERVER_URL}/api/v1/admin/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if(!login.ok) throw new Error(`relay admin login failed: ${login.status} ${await login.text()}`);
  const { token } = await login.json() as { token: string };
  const name = process.env.MATCHMAKER_NAME ?? `hardcode-quick-${publicKey.slice(0, 12)}`;
  const registered = await fetch(`${RELAY_SERVER_URL}/api/v1/matchmaker`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ name, publicKey }),
  });
  if(!registered.ok && registered.status !== 409){
    throw new Error(`registering with the relay failed: ${registered.status} ${await registered.text()}`);
  }
  console.log(`Registered with the relay as ${name}`);
}

registerWithRelay().then(() => {
  app.listen(PORT, () => {
    console.log(`Matchmaking server running on port ${PORT}`);
  });
}, (error) => {
  console.error(error);
  process.exit(1);
});

