// The TS implementation of every adapter op, calling the same code the
// match-agent runs. Used two ways: served over stdio by ts-adapter.ts (so the
// suite can check its own wiring end to end), and called in-process by the
// suite as the reference every other implementation is compared against.

import {
  canonicalJSONStringify, createShaFromJSON, SIGNATURE_ASYMMETRIC, ENCRYPT_SYMMETRIC,
  SymmetricEncryptionKey, fileExtension,
} from "@roster-lock/utils";
import { runSelection, calculatePieceVersion } from "@roster-lock/shared";
import { getScriptGlobals, parseScriptConfigs, canonicalScriptPath } from "@roster-lock/plugin-runtime";
import type { RosterLockV1Config, ScriptStarter, UntrustedScript, UntrustedConfig } from "@roster-lock/types";
import luaModule from "@roster-lock/untrusted-lua";
import tsModule from "@roster-lock/untrusted-ts";
import jsonConfigModule from "@roster-lock/untrusted-config-json";
import json5ConfigModule from "@roster-lock/untrusted-config-json5";

import { AdapterOps, AdapterOpName, JsonValue, ADAPTER_PROTOCOL_VERSION } from "./adapter-protocol.js";

type PrivateKey = Parameters<typeof SIGNATURE_ASYMMETRIC.createSignature>[0];
type PublicKey = Parameters<typeof SIGNATURE_ASYMMETRIC.verifySignature>[0];
type EngineAsset = RosterLockV1Config["engine"]["pieceDefinitions"][string]["assets"][number];

// The Lua plugin is CommonJS with a default export; from ESM that arrives as
// either the runner itself or { default: runner } depending on the loader.
const LUA_RUNNER: UntrustedScript<any> = (luaModule as unknown as { default?: UntrustedScript<any> }).default
  ?? (luaModule as unknown as UntrustedScript<any>);

const TS_RUNNER: UntrustedScript<any> = (tsModule as unknown as { default?: UntrustedScript<any> }).default
  ?? (tsModule as unknown as UntrustedScript<any>);

const SCRIPT_RUNNERS: Array<UntrustedScript<any>> = [LUA_RUNNER, TS_RUNNER];

const CONFIG_PLUGINS: Array<UntrustedConfig> = [jsonConfigModule, json5ConfigModule].map((module) => (
  (module as unknown as { default?: UntrustedConfig }).default ?? (module as unknown as UntrustedConfig)
));

function runnerFor(src: string){
  const extension = fileExtension(src);
  const runner = extension ? SCRIPT_RUNNERS.find((r) => r.extensions.includes(extension)) : undefined;
  if(!runner) throw new Error(`Cannot run script of type ${extension}`);
  return runner;
}

// Same steps as plugin-runtime's runUntrustedScript, but with the runner
// passed in instead of loaded from a plugin folder.
export async function runScript(starter: ScriptStarter): Promise<unknown> {
  const script = starter.config.selection.scriptDictionary[starter.entryScript.src];
  if(!script) throw new Error("Missing entry script " + starter.entryScript.src);
  const runner = runnerFor(starter.entryScript.src);
  const configs = await parseScriptConfigs(starter.config.selection.scriptDictionary, runner, CONFIG_PLUGINS);
  // getScriptGlobals sorts randomSeeds in place - don't touch the caller's array.
  const globals = getScriptGlobals({ ...starter, randomSeeds: [...starter.randomSeeds] }, runner, configs);
  return runner.runScript(
    globals, starter.purpose, script.content, starter.entryScript.method || "main",
    canonicalScriptPath(starter.entryScript.src),
  );
}

// JSON-round-trip a script result, the way it crosses the match-agent's
// process and network boundaries (undefined becomes null or disappears).
function asJson(value: unknown): JsonValue {
  return value === undefined ? null : JSON.parse(JSON.stringify(value));
}

// The room ops drive a machine's protocol state machine without sockets -
// something only native implementations expose. The match-agent's room is
// covered by its own relay-protocol tests against real relays, so the TS
// adapter leaves them out and the suite skips those checks.
type RoomOp = "roomOpen" | "roomFrame" | "roomTick";
type Handlers = { [Op in Exclude<AdapterOpName, RoomOp>]: (input: AdapterOps[Op]["input"]) => Promise<AdapterOps[Op]["output"]> };

export const TS_IMPLEMENTATION: Handlers = {
  async hello(){
    return {
      implementation: "typescript (match-agent)",
      protocolVersion: ADAPTER_PROTOCOL_VERSION,
      ops: Object.keys(TS_IMPLEMENTATION),
      scriptExtensions: SCRIPT_RUNNERS.flatMap((r) => r.extensions),
    };
  },

  async canonicalJson({ value }){
    return canonicalJSONStringify(value);
  },

  async sha256Json({ value }){
    return createShaFromJSON(value);
  },

  async signRoomAuth({ privateKey, publicKey, roomId, timestamp }){
    return SIGNATURE_ASYMMETRIC.createSignature(privateKey as PrivateKey, {
      service: "room-ws", roomId, publicKey, timestamp,
    });
  },

  async verifySignature({ publicKey, signature, message }){
    return SIGNATURE_ASYMMETRIC.verifySignature(publicKey as PublicKey, signature, message);
  },

  async aesGcmEncrypt({ key, value }){
    return ENCRYPT_SYMMETRIC.encryptValue(key as SymmetricEncryptionKey, value);
  },

  async aesGcmDecrypt({ key, ciphertext }){
    return asJson(await ENCRYPT_SYMMETRIC.decryptValue(key as SymmetricEncryptionKey, ciphertext));
  },

  async pieceVersion({ files }){
    const byPath = new Map<string, Uint8Array>();
    const assets = new Map<string, { assets: Array<EngineAsset> }>();
    for(const file of files){
      byPath.set(file.path, Buffer.from(file.contentBase64, "base64"));
      // calculatePieceVersion only reads the matching asset's classification.
      const asset = { name: file.classification, classification: file.classification, count: "*", glob: [] };
      assets.set(file.path, { assets: [asset as unknown as EngineAsset] });
    }
    return calculatePieceVersion(assets, async (path) => {
      const bytes = byPath.get(path)!;
      return { byteSize: bytes.byteLength, stream: (async function*(){ yield bytes; })() };
    });
  },

  async prng({ config, purpose, randomSeeds, calls }){
    const globals = getScriptGlobals(
      { config, purpose, randomSeeds: [...randomSeeds], entryScript: { src: "conformance.lua" } },
      LUA_RUNNER, new Map(),
    );
    return calls.map((call) => {
      switch(call.fn){
        case "float": return globals.randomFloat();
        case "int": return globals.randomInt(call.min, call.max);
        case "shuffle": return globals.shuffleIndexes(call.length, call.offset);
      }
    });
  },

  async runScript(input){
    return asJson(await runScript(input));
  },

  async runSelection({ config, gameControlled, userInputs }){
    return runSelection(config, gameControlled, userInputs, runScript);
  },
};

// Some code (e.g. the Lua runner's parseLuaError) throws plain objects with a
// `message`, not Errors - report that message rather than "[object Object]".
export function errorMessage(e: unknown): string {
  if(e instanceof Error) return e.message;
  if(typeof e === "object" && e !== null && typeof (e as { message?: unknown }).message === "string"){
    return (e as { message: string }).message;
  }
  return String(e);
}
