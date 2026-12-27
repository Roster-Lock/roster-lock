import { canonicalJSONStringify } from "../../JSON";
import { strToBuffer, uint8ArrayToHex, hexToUint8Array } from "../../string";
import { mergeBuffers } from "../../buffer";

type PublicKey = string & { readonly __brand: "SignaturePublicKey" };
type PrivateKey = string & { readonly __brand: "SignaturePrivateKey" };

export interface AsymmetricSignatureKeyPair {
  privateSigningKey: PrivateKey;
  publicVerificationKey: PublicKey;
}

export const SIGNATURE_ASYMMETRIC = {
  generateKeyPair: generateAsymmetricSignatureKeyPair,
  createSignature: createAsymmetricMessageSignature,
  verifySignature: verifyAsymmetricMessageSignature,
  publicKeyFor: publicKeyForPrivateKey,
  parseKey: parseSignatureKey,
};

// The algorithm a key names. It comes from the key, never from the signature,
// so a verifier can't be talked into a different one. Mirrors
// SignatureAlgorithm in native/rust/core/src/crypto.rs.
//
// - "ed25519": RFC 8032. Untagged hex: a 32-byte key (the private key is the
//   seed), a 64-byte signature.
// - "ed25519-mldsa44": Ed25519 and ML-DSA-44 (FIPS 204) together, tagged
//   `ed25519-mldsa44:`. Both halves sign HYBRID_DOMAIN || utf8(canonical(message))
//   and both must verify, so it holds as long as either algorithm does - ML-DSA
//   against a quantum computer, Ed25519 against a flaw in ML-DSA or its young
//   implementations. Private key: Ed25519 seed (32) || ML-DSA seed (32, FIPS
//   204 KeyGen_internal's xi). Public key: Ed25519 (32) || ML-DSA-44 (1312).
//   Signature: Ed25519 (64) || ML-DSA-44 (2420, the deterministic variant,
//   empty context). All hex.
export type SignatureAlgorithm = "ed25519" | "ed25519-mldsa44";

// The algorithm new machine keys use.
export const DEFAULT_SIGNATURE_ALGORITHM: SignatureAlgorithm = "ed25519-mldsa44";

// What a hybrid key's halves sign in front of the message. It keeps the
// Ed25519 half from passing as a plain Ed25519 signature of the message.
const HYBRID_DOMAIN = strToBuffer("roster-lock/ed25519-mldsa44\0");

const LENGTHS = {
  "ed25519": { privateKey: 32, publicKey: 32, signature: 64 },
  "ed25519-mldsa44": { privateKey: 64, publicKey: 32 + 1312, signature: 64 + 2420 },
} as const satisfies Record<SignatureAlgorithm, unknown>;

// Splits a (public or private) signature key into its algorithm and its key
// material's hex. Ed25519 is written untagged; any other algorithm is
// `tag:hex`. An explicit `ed25519:` is rejected so each key has exactly one
// spelling - keys are identities. Mirrors parse_signature_key in Rust.
export function parseSignatureKey(key: string): { algorithm: SignatureAlgorithm, keyHex: string } {
  const colon = key.indexOf(":");
  if(colon === -1) return { algorithm: "ed25519", keyHex: key };
  const tag = key.slice(0, colon);
  if(tag === "ed25519") throw new Error(`Ed25519 keys are written without a tag (not "ed25519:...")`);
  if(tag === "ed25519-mldsa44") return { algorithm: tag, keyHex: key.slice(colon + 1) };
  throw new Error(`unsupported signature algorithm "${tag}"`);
}

function spellKey(algorithm: SignatureAlgorithm, bytes: Uint8Array){
  const hex = uint8ArrayToHex(bytes);
  return algorithm === "ed25519" ? hex : `${algorithm}:${hex}`;
}

function bytesOfLength(hex: string, length: number, what: string){
  const bytes = hexToUint8Array(hex);
  if(bytes.length !== length) throw new Error(`${what} must be ${length} bytes`);
  return bytes;
}

// ASN.1 DER wrappers for raw 32-byte Ed25519 keys (RFC 8410)
const PKCS8_HEADER = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
  0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);
const SPKI_HEADER = new Uint8Array([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65,
  0x70, 0x03, 0x21, 0x00,
]);

const ED25519 = { name: "Ed25519" } as const;

function base64urlToBytes(b64url: string): Uint8Array {
  const b64 = b64url.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(b64), c => c.charCodeAt(0));
}

async function importPrivKey(raw: Uint8Array, extractable = false) {
  return crypto.subtle.importKey("pkcs8", mergeBuffers([PKCS8_HEADER, raw]), ED25519, extractable, ["sign"]);
}

async function importPubKey(raw: Uint8Array) {
  return crypto.subtle.importKey("spki", mergeBuffers([SPKI_HEADER, raw]), ED25519, false, ["verify"]);
}

async function ed25519PublicKey(seed: Uint8Array){
  const jwk = await crypto.subtle.exportKey("jwk", await importPrivKey(seed, true)) as { x: string };
  return base64urlToBytes(jwk.x);
}

async function ed25519Sign(seed: Uint8Array, message: Uint8Array){
  return new Uint8Array(await crypto.subtle.sign(ED25519, await importPrivKey(seed), message as Uint8Array<ArrayBuffer>));
}

async function ed25519Verify(publicKey: Uint8Array, signature: Uint8Array, message: Uint8Array){
  return crypto.subtle.verify(ED25519, await importPubKey(publicKey), signature as Uint8Array<ArrayBuffer>, message as Uint8Array<ArrayBuffer>);
}

const hybridMessage = (message: Uint8Array) => mergeBuffers([HYBRID_DOMAIN, message]);

export async function generateAsymmetricSignatureKeyPair(
  algorithm: SignatureAlgorithm = DEFAULT_SIGNATURE_ALGORITHM,
): Promise<AsymmetricSignatureKeyPair> {
  const random = crypto.getRandomValues(new Uint8Array(LENGTHS[algorithm].privateKey));
  const privateSigningKey = spellKey(algorithm, random) as PrivateKey;
  return { privateSigningKey, publicVerificationKey: await publicKeyForPrivateKey(privateSigningKey) };
}

// The public key for a private key, in the same algorithm and spelling.
export async function publicKeyForPrivateKey(privateSigningKey: PrivateKey): Promise<PublicKey> {
  const { algorithm, keyHex } = parseSignatureKey(privateSigningKey);
  const privateKey = bytesOfLength(keyHex, LENGTHS[algorithm].privateKey, "private key");
  switch(algorithm){
    case "ed25519":
      return spellKey(algorithm, await ed25519PublicKey(privateKey)) as PublicKey;
    case "ed25519-mldsa44": {
      const { ml_dsa44 } = await import("@noble/post-quantum/ml-dsa.js");
      const mldsa = ml_dsa44.keygen(privateKey.subarray(32));
      return spellKey(algorithm, mergeBuffers([
        await ed25519PublicKey(privateKey.subarray(0, 32)), mldsa.publicKey,
      ])) as PublicKey;
    }
  }
}

// The private key's signature of utf8(canonical(message)), as hex, in the
// key's algorithm. Deterministic: the same key and message always give the
// same signature, in Rust too.
export async function createAsymmetricMessageSignature(
  privateSigningKey: PrivateKey,
  message: any,
): Promise<string> {
  const { algorithm, keyHex } = parseSignatureKey(privateSigningKey);
  const privateKey = bytesOfLength(keyHex, LENGTHS[algorithm].privateKey, "private key");
  const messageBytes = strToBuffer(canonicalJSONStringify(message));
  switch(algorithm){
    case "ed25519":
      return uint8ArrayToHex(await ed25519Sign(privateKey, messageBytes));
    case "ed25519-mldsa44": {
      const { ml_dsa44 } = await import("@noble/post-quantum/ml-dsa.js");
      const signed = hybridMessage(messageBytes);
      const mldsa = ml_dsa44.keygen(privateKey.subarray(32));
      return uint8ArrayToHex(mergeBuffers([
        await ed25519Sign(privateKey.subarray(0, 32), signed),
        ml_dsa44.sign(signed, mldsa.secretKey, { extraEntropy: false }),
      ]));
    }
  }
}

// Whether `signature` is the key's signature of canonical(message), in the
// key's algorithm. Malformed or unsupported keys and malformed signatures are
// simply invalid.
export async function verifyAsymmetricMessageSignature(
  publicVerificationKey: PublicKey,
  signature: string,
  message: any,
): Promise<boolean> {
  try {
    const { algorithm, keyHex } = parseSignatureKey(publicVerificationKey);
    const publicKey = bytesOfLength(keyHex, LENGTHS[algorithm].publicKey, "public key");
    const signatureBytes = bytesOfLength(signature, LENGTHS[algorithm].signature, "signature");
    const messageBytes = strToBuffer(canonicalJSONStringify(message));
    switch(algorithm){
      case "ed25519":
        return await ed25519Verify(publicKey, signatureBytes, messageBytes);
      case "ed25519-mldsa44": {
        const { ml_dsa44 } = await import("@noble/post-quantum/ml-dsa.js");
        const signed = hybridMessage(messageBytes);
        const ed25519Ok = await ed25519Verify(publicKey.subarray(0, 32), signatureBytes.subarray(0, 64), signed);
        const mldsaOk = ml_dsa44.verify(signatureBytes.subarray(64), signed, publicKey.subarray(32));
        return ed25519Ok && mldsaOk;
      }
    }
  } catch(e) {
    return false;
  }
}

/*
// Types Test
(async()=>{
  const keys = await ASYMMETRIC_SIGNATURE.generateKeyPair();
  const value = { hello: "world" };
  const signature = await ASYMMETRIC_SIGNATURE.createSignature(
    keys.privateSigningKey, value
  )
  const valid = await ASYMMETRIC_SIGNATURE.verifySignature(
    keys.publicVerificationKey, signature, value
  )
})()
*/
