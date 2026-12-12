// The wire format between the conformance suite and an implementation's
// adapter process. One JSON object per line on the adapter's stdin, one JSON
// object per line on its stdout, matched by `id`. Lines end with "\n" only:
// U+2028/U+2029 can appear unescaped inside JSON strings and are not line
// breaks. Responses may come back in any order. Anything the adapter writes
// to stderr is kept for failure messages and otherwise ignored.
//
// An adapter is a thin wrapper: it decodes the op, calls its implementation's
// own code, and encodes the answer. It must never reimplement logic itself -
// the point is to test the implementation, not the adapter.

import type {
  RosterLockV1Config, GameControlledSelections, UserSelection, UntrustedScriptRef,
  ScriptPurposeInput, FinalSelection,
} from "@roster-lock/types";

export const ADAPTER_PROTOCOL_VERSION = 1;

export type JsonValue = null | boolean | number | string | Array<JsonValue> | { [key: string]: JsonValue };

// A file inside a piece, for the piece version hash.
export type PieceFileInput = {
  path: string,
  classification: "logic" | "media" | "doc",
  contentBase64: string,
};

// One draw from a script's seeded RNG, in the order the script would make it.
export type PrngCall =
  | { fn: "float" }
  | { fn: "int", min: number, max: number }
  | { fn: "shuffle", length: number, offset: number };

export type UserInputs = Record<string, { userSelection: UserSelection, randomSeed: string }>;

export type AdapterOps = {
  // Handshake. `ops` lists which ops below the adapter implements; the suite
  // skips (and reports) checks for the rest, so an implementation can be
  // brought up one area at a time.
  hello: {
    input: Record<string, never>,
    output: { implementation: string, protocolVersion: number, ops: Array<string>, scriptExtensions: Array<string> },
  },

  // Protocol 2.2
  canonicalJson: { input: { value: JsonValue }, output: string },
  // sha256(utf8(canonical(value))) as hex - the lock config hash.
  sha256Json: { input: { value: JsonValue }, output: string },

  // Protocol 3.2: Ed25519 over canonical({ service: "room-ws", roomId, publicKey, timestamp }).
  signRoomAuth: {
    input: { privateKey: string, publicKey: string, roomId: string, timestamp: number },
    output: string,
  },
  verifySignature: {
    input: { publicKey: string, signature: string, message: JsonValue },
    output: boolean,
  },

  // Protocol 2.3: encrypt canonical(value) with a fresh random IV.
  aesGcmEncrypt: { input: { key: string, value: JsonValue }, output: string },
  aesGcmDecrypt: { input: { key: string, ciphertext: string }, output: JsonValue },

  // Protocol 6.1
  pieceVersion: {
    input: { files: Array<PieceFileInput> },
    output: { logic: string, media: string, docs: string },
  },

  // Protocol 8.4: the RNG a script with this purpose would get.
  prng: {
    input: { config: RosterLockV1Config, purpose: ScriptPurposeInput, randomSeeds: Array<string>, calls: Array<PrngCall> },
    output: Array<number | Array<number>>,
  },

  // Protocol 8: run one script and return its raw result.
  runScript: {
    input: {
      config: RosterLockV1Config,
      randomSeeds: Array<string>,
      purpose: ScriptPurposeInput,
      entryScript: UntrustedScriptRef,
    },
    output: JsonValue,
  },

  // Protocol 4-6: a machine in a room, driven by the suite acting as the
  // relay. One session per room; the adapter runs the machine's jobs
  // immediately (selection with its script runner; downloads complete with no
  // pieces - the piece store isn't part of these checks).
  roomOpen: {
    input: {
      session: string,
      machines: Array<{ publicKey: string, playerCount: number }>,
      ownPublicKey: string,
      playerSelections: Record<string, UserSelection>,
      config: RosterLockV1Config,
      gameControlled: GameControlledSelections,
      nowMs: number,
    },
    output: RoomStep,
  },
  roomFrame: { input: { session: string, frame: string, nowMs: number }, output: RoomStep },
  roomTick: { input: { session: string, nowMs: number }, output: RoomStep },

  // Protocol 7
  runSelection: {
    input: { config: RosterLockV1Config, gameControlled: GameControlledSelections, userInputs: UserInputs },
    output: FinalSelection,
  },
};

// What the machine did in response: frames for the relay (JSON text, in
// order) and events for the game.
export type RoomStep = { outgoing: Array<string>, events: Array<RoomEventOut> };
export type RoomEventOut =
  | { type: "phase", phase: string }
  | { type: "peerDownload", update: JsonValue }
  | { type: "completed", finalSelection: FinalSelection, downloadResults: JsonValue }
  | { type: "failed", reason: string };

export type AdapterOpName = keyof AdapterOps;

export type AdapterRequest<Op extends AdapterOpName = AdapterOpName> = {
  id: number,
  op: Op,
  input: AdapterOps[Op]["input"],
};

// `error` is a human-readable message. The suite checks *that* an op failed
// when the reference fails, but not the wording: messages are for people.
export type AdapterResponse =
  | { id: number, ok: true, output: unknown }
  | { id: number, ok: false, error: string };
