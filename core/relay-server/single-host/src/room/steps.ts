import { MessageBridge, createKeyedRateGate, compareJSON } from "@roster-lock/utils";

type UserPublicKey = string;
export type RoomUser = { bridge: MessageBridge, publicKey: UserPublicKey };

// A rejected bridge.sendRequest() surfaces the remote side's thrown error as
// a plain string, not an Error (see MessageBridge's RequestHandler - it
// always ships `e.message` or the raw string across the wire) - callers that
// assume `(e as Error).message` on a room failure reason get `undefined`.
export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "string") return e;
  return "Unknown Error";
}

// match-agent throttles each piece's progress ticks to one per 250ms; this
// floor sits a little under that so network jitter doesn't drop well-behaved
// ticks, while a sender that ignores the throttle can't flood every peer.
const PROGRESS_MIN_INTERVAL_MS = 200;

const PING_INTERVAL = 1_000;
// Mirrors relay-server-cf's DEFAULT_USER_TIMEOUT_LENGTH - a ping going
// unanswered this long is how a dead connection gets noticed, now that
// there's no hibernation-driven alarm doing it for us.
const PING_TIMEOUT = 5_000;

// This machine drives every step by pushing a request to all connected
// users and waiting for all of them to answer, instead of relay-server-cf's
// pattern of accumulating one incoming message at a time into Durable
// Object storage (that existed to survive hibernation between messages,
// which an always-on in-memory process doesn't need).
// beforeFinish runs once every machine has downloaded, before they're told
// the room is done ("all-download"): the success webhook goes there, as on
// relay-server-cf, so the coordinator knows the room before any machine
// moves on to it.
export async function runRoomSteps(
  users: Array<RoomUser>, pluginManifestCommit: string | null, beforeFinish: () => Promise<void>,
) {
  const pingAbortController = new AbortController();

  try {
    await Promise.race([
      runRoom(users, pluginManifestCommit, beforeFinish),
      Promise.race(users.map(user => keepPing(user.bridge, pingAbortController.signal))),
      Promise.race(users.map(user => waitForError(user.bridge))),
    ]);
  } catch (e) {
    const message = errorMessage(e);
    for (const user of users) {
      // Best-effort: a peer may already be gone (e.g. it's the one that
      // disconnected), in which case sendEvent throws - that must not stop
      // the rest from being told, or replace the real failure reason below.
      try {
        user.bridge.sendEvent("error", message);
      } catch (sendError) {
        console.error("Failed to send error event to a bridge", sendError);
      }
    }
    throw e;
  } finally {
    pingAbortController.abort();
  }
}

function waitForError(user: MessageBridge) {
  return new Promise<never>((_resolve, reject) => {
    user.onEvent("error", (error) => {
      reject(new Error(error.toString()));
    });
  });
}

async function keepPing(user: MessageBridge, abortSignal: AbortSignal) {
  while (!abortSignal.aborted) {
    const result = await Promise.race([
      user.sendRequest("ping", "ping"),
      delay(PING_TIMEOUT).then(() => { throw new Error("Ping timed out"); }),
    ]);
    if (result !== "pong") throw new Error("Invalid Response");
    await delay(PING_INTERVAL);
  }
}

function delay(ms: number) {
  return new Promise<void>(resolve => setTimeout(resolve, ms));
}

const UNSET_FINAL = Symbol("unset-final");
const INVALID_FINAL = Symbol("invalid-final");
async function runRoom(users: Array<RoomUser>, pluginManifestCommit: string | null, beforeFinish: () => Promise<void>) {
  // Every machine confirms it runs the room's pinned plugin versions before
  // anything else (docs/v2/room-protocol-v1.md section 5.0). A mismatch
  // comes back as an error response, which fails the room with its reason.
  await Promise.all(users.map(async (user) => {
    const result = await user.bridge.sendRequest("plugin-check", { pluginManifestCommit });
    if (result !== "ok") throw new Error("Invalid Plugin Check Value");
  }));

  const userCommits: Record<UserPublicKey, any> = {};
  await Promise.all(users.map(async (user) => {
    const commit = await user.bridge.sendRequest("user-selection", {});
    userCommits[user.publicKey] = commit;
  }));

  const userReveals: Record<UserPublicKey, any> = {};
  await Promise.all(users.map(async (user) => {
    const reveal = await user.bridge.sendRequest("all-selection-for-user-decryption", userCommits);
    userReveals[user.publicKey] = reveal;
  }));

  let userFinals: typeof UNSET_FINAL | typeof INVALID_FINAL | Record<string, any> = UNSET_FINAL;
  await Promise.all(users.map(async (user) => {
    const final = await user.bridge.sendRequest("all-decryption-for-user-final", userReveals);
    if (userFinals === INVALID_FINAL) return;
    if (userFinals === UNSET_FINAL) {
      userFinals = final;
      return;
    }
    // compareJSON (canonical stringify) rather than a deep-equal: it's the
    // same rule relay-server-cf uses, and it treats -0 and 0 as equal.
    if (!compareJSON(userFinals, final)) {
      userFinals = INVALID_FINAL;
      throw new Error("Final Selection Mismatch");
    }
  }));

  // Tagged with the sender's publicKey here, from the connection it arrived
  // on, so peers know whose update it is without trusting the sender to say.
  // Only the repeated ticks are rate-limited - start/finished/failure are
  // state changes every peer needs to see.
  const progressGate = createKeyedRateGate(PROGRESS_MIN_INTERVAL_MS);
  for (const user of users) {
    user.bridge.onEvent("download-progress", (data) => {
      if (typeof data !== "object" || data === null || Array.isArray(data)) return;
      if (data.type === "download-progress") {
        const versions = data.pieceVersions ?? {};
        const key = `${user.publicKey}:${data.pieceType}:${versions.logic}:${versions.media}`;
        if (!progressGate.allow(key)) return;
      }
      const tagged = { ...data, publicKey: user.publicKey };
      for (const otherUser of users) {
        otherUser.bridge.sendEvent("download-progress", tagged);
      }
    });
  }

  await Promise.all(users.map(async (user) => {
    await user.bridge.sendRequest("user-download", {});
  }));

  await beforeFinish();
  for (const user of users) {
    user.bridge.sendEvent("all-download", {});
  }
}
