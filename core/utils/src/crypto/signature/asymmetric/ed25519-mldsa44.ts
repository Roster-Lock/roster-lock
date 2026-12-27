import { mergeBuffers } from "../../../buffer";
import { strToBuffer } from "../../../string";
import { ED25519 } from "./ed25519";
import type { SignatureAlgorithmImplementation } from "./index";

// Ed25519 and ML-DSA-44 (FIPS 204) together. Both halves sign
// HYBRID_DOMAIN || message and both must verify, so it holds as long as either
// algorithm does - ML-DSA against a quantum computer, Ed25519 against a flaw in
// ML-DSA or its young implementations.
//
// Private key: Ed25519 seed (32) || ML-DSA seed (32, FIPS 204 KeyGen_internal's xi).
// Public key: Ed25519 (32) || ML-DSA-44 (1312).
// Signature: Ed25519 (64) || ML-DSA-44 (2420, deterministic, empty context).
//
// Mirrors SignatureAlgorithm::Ed25519MlDsa44 in native/rust/core/src/crypto.rs.

// What the halves sign in front of the message. It keeps the Ed25519 half from
// passing as a plain Ed25519 signature of the message.
const HYBRID_DOMAIN = strToBuffer("roster-lock/ed25519-mldsa44\0");

const signedMessage = (message: Uint8Array) => mergeBuffers([HYBRID_DOMAIN, message]);

// noble is ESM-only and this package compiles to CommonJS, so it's loaded with
// import(), which also keeps it out of bundles that only use Ed25519.
const mlDsa44 = async () => (await import("@noble/post-quantum/ml-dsa.js")).ml_dsa44;

export const ED25519_MLDSA44: SignatureAlgorithmImplementation = {
  lengths: { privateKey: 32 + 32, publicKey: 32 + 1312, signature: 64 + 2420 },

  generatePrivateKey(){
    return crypto.getRandomValues(new Uint8Array(64));
  },

  async publicKey(privateKey){
    const mldsa = (await mlDsa44()).keygen(privateKey.subarray(32));
    return mergeBuffers([await ED25519.publicKey(privateKey.subarray(0, 32)), mldsa.publicKey]);
  },

  async sign(privateKey, message){
    const ml_dsa44 = await mlDsa44();
    const signed = signedMessage(message);
    const mldsa = ml_dsa44.keygen(privateKey.subarray(32));
    return mergeBuffers([
      await ED25519.sign(privateKey.subarray(0, 32), signed),
      ml_dsa44.sign(signed, mldsa.secretKey, { extraEntropy: false }),
    ]);
  },

  async verify(publicKey, signature, message){
    const ml_dsa44 = await mlDsa44();
    const signed = signedMessage(message);
    const ed25519Ok = await ED25519.verify(publicKey.subarray(0, 32), signature.subarray(0, 64), signed);
    const mldsaOk = ml_dsa44.verify(signature.subarray(64), signed, publicKey.subarray(32));
    return ed25519Ok && mldsaOk;
  },
};
