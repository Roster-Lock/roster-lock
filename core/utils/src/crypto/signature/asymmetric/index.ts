import { canonicalJSONStringify } from "../../../JSON";
import { strToBuffer, uint8ArrayToHex, hexToUint8Array } from "../../../string";
import { ED25519 } from "./ed25519";
import { ED25519_MLDSA44 } from "./ed25519-mldsa44";

type PublicKey = string & { readonly __brand: "SignaturePublicKey" };
type PrivateKey = string & { readonly __brand: "SignaturePrivateKey" };

export interface AsymmetricSignatureKeyPair {
  privateSigningKey: PrivateKey;
  publicVerificationKey: PublicKey;
}

// One algorithm, on raw bytes. Spelling keys, hex and canonical JSON are this
// file's job.
export interface SignatureAlgorithmImplementation {
  lengths: { privateKey: number, publicKey: number, signature: number },
  generatePrivateKey(): Uint8Array,
  publicKey(privateKey: Uint8Array): Promise<Uint8Array>,
  sign(privateKey: Uint8Array, message: Uint8Array): Promise<Uint8Array>,
  verify(publicKey: Uint8Array, signature: Uint8Array, message: Uint8Array): Promise<boolean>,
}

// The algorithm a key names. It comes from the key, never from the signature,
// so a verifier can't be talked into a different one. A key is `tag:hex`; an
// untagged key is Ed25519. Mirrors SignatureAlgorithm in
// native/rust/core/src/crypto.rs.
const ALGORITHMS = {
  "ed25519": ED25519,
  "ed25519-mldsa44": ED25519_MLDSA44,
} as const satisfies Record<string, SignatureAlgorithmImplementation>;

export type SignatureAlgorithm = keyof typeof ALGORITHMS;

// The algorithm new machine keys use.
export const DEFAULT_SIGNATURE_ALGORITHM: SignatureAlgorithm = "ed25519-mldsa44";

const isAlgorithm = (tag: string): tag is SignatureAlgorithm => Object.prototype.hasOwnProperty.call(ALGORITHMS, tag);

export type ParsedSignatureKey = {
  algorithm: SignatureAlgorithm,
  keyHex: string,
  // Whether the key was written with its tag. Ed25519 may be either
  // ("ed25519:<hex>" or plain hex); every other algorithm is always tagged.
  tagged: boolean,
};

// Splits a (public or private) signature key into its algorithm and its key
// material's hex. Mirrors parse_signature_key in Rust.
export function parseSignatureKey(key: string): ParsedSignatureKey {
  const colon = key.indexOf(":");
  if(colon === -1) return { algorithm: "ed25519", keyHex: key, tagged: false };
  const tag = key.slice(0, colon);
  if(!isAlgorithm(tag)) throw new Error(`unsupported signature algorithm "${tag}"`);
  return { algorithm: tag, keyHex: key.slice(colon + 1), tagged: true };
}

function spellKey(algorithm: SignatureAlgorithm, bytes: Uint8Array, tagged: boolean){
  const hex = uint8ArrayToHex(bytes);
  return algorithm === "ed25519" && !tagged ? hex : `${algorithm}:${hex}`;
}

function bytesOfLength(hex: string, length: number, what: string){
  const bytes = hexToUint8Array(hex);
  if(bytes.length !== length) throw new Error(`${what} must be ${length} bytes`);
  return bytes;
}

function parsePrivateKey(privateSigningKey: string){
  const parsed = parseSignatureKey(privateSigningKey);
  const implementation = ALGORITHMS[parsed.algorithm];
  const bytes = bytesOfLength(parsed.keyHex, implementation.lengths.privateKey, "private key");
  return { ...parsed, implementation, bytes };
}

// A new key pair. Ed25519 keys come out untagged unless `tagged` is set.
export async function generateAsymmetricSignatureKeyPair(
  algorithm: SignatureAlgorithm = DEFAULT_SIGNATURE_ALGORITHM,
  { tagged = false }: { tagged?: boolean } = {},
): Promise<AsymmetricSignatureKeyPair> {
  const random = ALGORITHMS[algorithm].generatePrivateKey();
  const privateSigningKey = spellKey(algorithm, random, tagged) as PrivateKey;
  return { privateSigningKey, publicVerificationKey: await publicKeyForPrivateKey(privateSigningKey) };
}

// The public key for a private key, in the same algorithm and spelling.
export async function publicKeyForPrivateKey(privateSigningKey: PrivateKey): Promise<PublicKey> {
  const { algorithm, tagged, implementation, bytes } = parsePrivateKey(privateSigningKey);
  return spellKey(algorithm, await implementation.publicKey(bytes), tagged) as PublicKey;
}

// The private key's signature of utf8(canonical(message)), as hex, in the
// key's algorithm. Deterministic: the same key and message always give the
// same signature, in Rust too.
export async function createAsymmetricMessageSignature(
  privateSigningKey: PrivateKey,
  message: any,
): Promise<string> {
  const { implementation, bytes } = parsePrivateKey(privateSigningKey);
  const signature = await implementation.sign(bytes, strToBuffer(canonicalJSONStringify(message)));
  return uint8ArrayToHex(signature);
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
    const implementation = ALGORITHMS[algorithm];
    return await implementation.verify(
      bytesOfLength(keyHex, implementation.lengths.publicKey, "public key"),
      bytesOfLength(signature, implementation.lengths.signature, "signature"),
      strToBuffer(canonicalJSONStringify(message)),
    );
  } catch(e) {
    return false;
  }
}

export const SIGNATURE_ASYMMETRIC = {
  generateKeyPair: generateAsymmetricSignatureKeyPair,
  createSignature: createAsymmetricMessageSignature,
  verifySignature: verifyAsymmetricMessageSignature,
  publicKeyFor: publicKeyForPrivateKey,
  parseKey: parseSignatureKey,
};
