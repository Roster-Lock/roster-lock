import type { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createHash, webcrypto } from "node:crypto";
import { SIGNATURE_ASYMMETRIC, ENCRYPT_SYMMETRIC, canonicalJSONStringify, hexToUint8Array } from "@roster-lock/utils";

import { AdapterClient, AdapterCommand, OpResult } from "./adapter-client.js";
import { AdapterOpName, AdapterOps, ADAPTER_PROTOCOL_VERSION } from "./adapter-protocol.js";
import { TS_IMPLEMENTATION, errorMessage } from "./ts-implementation.js";
import { registerRoomChecks } from "./room-checks.js";
import {
  JSON_VALUES, PIECE_FILE_SETS, SELECTION_CASES, PRNG_CASES, SCRIPT_CASES, SCRIPT_RANDOM_SEEDS,
  VALIDATION_PURPOSE, scriptConfig, TS_GLOBALS_CASES, tsScriptConfig,
} from "./cases.js";

// Injected, like the relay suite's ConformanceTestApi, so this package never
// resolves a second copy of vitest.
export type MachineConformanceTestApi = {
  describe: typeof describe;
  it: typeof it;
  expect: typeof expect;
  beforeAll: typeof beforeAll;
  afterAll: typeof afterAll;
};

type Hello = AdapterOps["hello"]["output"];

// Deterministic checks (docs/v2/room-protocol-v1.md section 11): every input
// goes to the adapter and to the TS reference, and the answers must match.
// When the reference fails, the adapter must fail too (wording isn't compared).
export function runMachineConformanceSuite(adapter: AdapterCommand, api: MachineConformanceTestApi){
  const { describe, it, expect, beforeAll, afterAll } = api;

  describe("machine conformance", () => {
    let client: AdapterClient;
    let hello: Hello;

    beforeAll(async () => {
      client = new AdapterClient(adapter);
      const result = await client.call("hello", {});
      if(!result.ok) throw new Error(`adapter hello failed: ${result.error}\n${client.stderrTail()}`);
      hello = result.output;
    }, 60_000);

    afterAll(async () => {
      await client?.close();
    });

    // Runs `body` only when the adapter says it implements `op`, so an
    // implementation can be brought up one area at a time.
    function check(name: string, op: AdapterOpName, body: () => Promise<void>){
      it(name, async (ctx) => {
        if(!hello.ops.includes(op)) ctx.skip(`adapter doesn't implement ${op}`);
        await body();
      });
    }

    async function reference<Op extends AdapterOpName>(op: Op, input: AdapterOps[Op]["input"]): Promise<OpResult<AdapterOps[Op]["output"]>> {
      try {
        const handler = (TS_IMPLEMENTATION as Partial<Record<AdapterOpName, unknown>>)[op] as (input: AdapterOps[Op]["input"]) => Promise<AdapterOps[Op]["output"]>;
        return { ok: true, output: await handler(input) };
      }catch(e){
        return { ok: false, error: errorMessage(e) };
      }
    }

    // The adapter's answer must equal the reference's (compared as canonical
    // JSON, so key order doesn't matter but array order does).
    // `rejectable`: the input isn't valid Unicode, so the adapter may reject
    // it instead of matching (see JSON_VALUES).
    async function expectSameAsReference<Op extends AdapterOpName>(op: Op, input: AdapterOps[Op]["input"], rejectable = false){
      const [expected, actual] = await Promise.all([reference(op, input), client.call(op, input)]);
      if(!expected.ok){
        expect(actual, `reference failed with "${expected.error}", so the adapter must fail too`).toMatchObject({ ok: false });
        return;
      }
      if(!actual.ok && rejectable) return;
      if(!actual.ok){
        throw new Error(`adapter failed with "${actual.error}", reference returned ${canonicalJSONStringify(expected.output)}`);
      }
      expect(canonicalJSONStringify(actual.output)).toBe(canonicalJSONStringify(expected.output));
    }

    it("speaks the current adapter protocol", () => {
      expect(hello.protocolVersion).toBe(ADAPTER_PROTOCOL_VERSION);
      expect(Array.isArray(hello.ops)).toBe(true);
    });

    describe("canonical JSON (protocol 2.2)", () => {
      for(const { name, value, rejectable } of JSON_VALUES){
        check(`canonical: ${name}`, "canonicalJson", () => expectSameAsReference("canonicalJson", { value }, rejectable));
        check(`sha256: ${name}`, "sha256Json", () => expectSameAsReference("sha256Json", { value }, rejectable));
      }
    });

    describe("Room auth signatures (protocol 2.3, 3.2)", () => {
      const TIMESTAMP = 1765000000000;
      const ROOM_ID = "3f1b2c1e-0000-4000-8000-000000000000";
      const ALGORITHMS = ["ed25519", "ed25519-mldsa44"] as const;

      check("signs the room auth message byte-for-byte like the reference", "signRoomAuth", async () => {
        for(const algorithm of ALGORITHMS){
          for(let i = 0; i < 5; i++){
            const keys = await SIGNATURE_ASYMMETRIC.generateKeyPair(algorithm);
            await expectSameAsReference("signRoomAuth", {
              privateKey: keys.privateSigningKey, publicKey: keys.publicVerificationKey,
              roomId: ROOM_ID, timestamp: TIMESTAMP + i,
            });
          }
        }
      });

      check("verifies reference signatures and rejects tampered ones", "verifySignature", async () => {
        const flip = (hex: string, at: number) => hex.slice(0, at) + (hex[at] === "0" ? "1" : "0") + hex.slice(at + 1);
        for(const algorithm of ALGORITHMS){
          const keys = await SIGNATURE_ASYMMETRIC.generateKeyPair(algorithm);
          for(const { value } of JSON_VALUES.filter((c) => !c.rejectable)){
            const signature = await SIGNATURE_ASYMMETRIC.createSignature(keys.privateSigningKey, value);
            await expectSameAsReference("verifySignature", { publicKey: keys.publicVerificationKey, signature, message: value });
            // The first and last characters: for the hybrid, one in each half.
            for(const at of [0, signature.length - 1]){
              await expectSameAsReference("verifySignature", { publicKey: keys.publicVerificationKey, signature: flip(signature, at), message: value });
            }
          }
        }
      });
    });

    describe("AES-256-GCM (protocol 2.3)", () => {
      check("decrypts what the reference encrypts", "aesGcmDecrypt", async () => {
        for(const { value } of JSON_VALUES.filter((c) => !c.rejectable)){
          const key = ENCRYPT_SYMMETRIC.generateKey();
          const ciphertext = await ENCRYPT_SYMMETRIC.encryptValue(key, value);
          await expectSameAsReference("aesGcmDecrypt", { key, ciphertext });
        }
      });

      check("fails to decrypt with the wrong key", "aesGcmDecrypt", async () => {
        const ciphertext = await ENCRYPT_SYMMETRIC.encryptValue(ENCRYPT_SYMMETRIC.generateKey(), { a: 1 });
        await expectSameAsReference("aesGcmDecrypt", { key: ENCRYPT_SYMMETRIC.generateKey(), ciphertext });
      });

      check("fails to decrypt when the key commitment doesn't match", "aesGcmDecrypt", async () => {
        const key = ENCRYPT_SYMMETRIC.generateKey();
        const [ivHex, bodyHex] = (await ENCRYPT_SYMMETRIC.encryptValue(key, { a: 1 })).split(":");
        const wrongCommitment = createHash("sha256").update(hexToUint8Array(ENCRYPT_SYMMETRIC.generateKey())).digest("hex");
        await expectSameAsReference("aesGcmDecrypt", { key, ciphertext: `${ivHex}:${bodyHex}:${wrongCommitment}` });
      });

      // Encryption uses a fresh IV, so outputs can't be compared directly.
      // Instead: the format must be hex(iv):hex(ciphertext||tag):hex(sha256(key)),
      // and the plaintext under it must be exactly the canonical JSON bytes.
      check("encrypts canonical JSON in the iv:ciphertext:keyCommitment format", "aesGcmEncrypt", async () => {
        for(const { name, value } of JSON_VALUES.filter((c) => !c.rejectable)){
          const key = ENCRYPT_SYMMETRIC.generateKey();
          const result = await client.call("aesGcmEncrypt", { key, value });
          if(!result.ok) throw new Error(`${name}: adapter failed: ${result.error}`);
          expect(result.output, name).toMatch(/^[0-9a-f]{24}:[0-9a-f]{32,}:[0-9a-f]{64}$/);
          const [ivHex, bodyHex, keyCommitment] = result.output.split(":");
          expect(keyCommitment, name).toBe(createHash("sha256").update(hexToUint8Array(key)).digest("hex"));
          const cryptoKey = await webcrypto.subtle.importKey("raw", hexToUint8Array(key), { name: "AES-GCM" }, false, ["decrypt"]);
          const plaintext = await webcrypto.subtle.decrypt(
            { name: "AES-GCM", iv: hexToUint8Array(ivHex) }, cryptoKey, hexToUint8Array(bodyHex),
          );
          expect(new TextDecoder().decode(plaintext), name).toBe(canonicalJSONStringify(value));
        }
      });

      check("uses a fresh IV each time", "aesGcmEncrypt", async () => {
        const key = ENCRYPT_SYMMETRIC.generateKey();
        const ivs = new Set<string>();
        for(let i = 0; i < 5; i++){
          const result = await client.call("aesGcmEncrypt", { key, value: { same: "value" } });
          if(!result.ok) throw new Error(result.error);
          ivs.add(result.output.split(":")[0]);
        }
        expect(ivs.size).toBe(5);
      });
    });

    describe("piece version hash (protocol 6.1)", () => {
      for(const { name, files } of PIECE_FILE_SETS){
        check(name, "pieceVersion", () => expectSameAsReference("pieceVersion", { files }));
      }
    });

    describe("script PRNG (protocol 8.4)", () => {
      for(const { name, config, purpose, randomSeeds, calls } of PRNG_CASES){
        check(name, "prng", () => expectSameAsReference("prng", { config, purpose, randomSeeds, calls }));
      }
    });

    describe("Lua scripts (protocol 8, rust-sdk 5.1)", () => {
      for(const { name, source, purpose, method } of SCRIPT_CASES){
        it(name, async (ctx) => {
          if(!hello.ops.includes("runScript")) ctx.skip("adapter doesn't implement runScript");
          if(!hello.scriptExtensions.includes(".lua")) ctx.skip("adapter has no .lua runner");
          await expectSameAsReference("runScript", {
            config: scriptConfig(source),
            randomSeeds: SCRIPT_RANDOM_SEEDS,
            purpose: purpose ?? VALIDATION_PURPOSE,
            entryScript: { src: "conformance.lua", method },
          });
        }, 30_000);
      }
    });

    // Only what the shared library supplies is compared (rust-sdk 5.2), for
    // each TS/JS extension the adapter runs.
    describe("TS/JS script globals (protocol 8, rust-sdk 5.2)", () => {
      for(const extension of [".ts", ".js"]){
        for(const { name, source, purpose, method } of TS_GLOBALS_CASES){
          // Type annotations only parse as .ts.
          const body = extension === ".ts" ? source : stripTypes(source);
          it(`${extension}: ${name}`, async (ctx) => {
            if(!hello.ops.includes("runScript")) ctx.skip("adapter doesn't implement runScript");
            if(!hello.scriptExtensions.includes(extension)) ctx.skip(`adapter has no ${extension} runner`);
            await expectSameAsReference("runScript", {
              config: tsScriptConfig(body, extension),
              randomSeeds: SCRIPT_RANDOM_SEEDS,
              purpose: purpose ?? VALIDATION_PURPOSE,
              entryScript: { src: `conformance${extension}`, method },
            });
          }, 30_000);
        }
      }
    });

    registerRoomChecks({ describe, it, expect }, {
      client: () => client,
      supports: (op) => hello.ops.includes(op),
    });

    describe("runSelection (protocol 7)", () => {
      for(const { name, config, gameControlled, userInputs } of SELECTION_CASES){
        check(name, "runSelection", () => expectSameAsReference("runSelection", {
          config, gameControlled: gameControlled ?? {}, userInputs,
        }));
      }
    });
  });
}

// The TS globals cases use only ": type" annotations on parameters and
// constants; drop them for the .js runs.
function stripTypes(source: string){
  return source.replace(/(\w|\))\s*:\s*(any|number|string|boolean)\b/g, "$1");
}
