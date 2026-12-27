import { mergeBuffers } from "../../../buffer";
import type { SignatureAlgorithmImplementation } from "./index";

// Ed25519 (RFC 8032) on WebCrypto. The private key is the 32-byte seed, the
// public key 32 bytes, a signature 64 bytes.

// ASN.1 DER wrappers for raw 32-byte Ed25519 keys (RFC 8410)
const PKCS8_HEADER = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
  0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);
const SPKI_HEADER = new Uint8Array([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65,
  0x70, 0x03, 0x21, 0x00,
]);

const WEBCRYPTO_ED25519 = { name: "Ed25519" } as const;

function base64urlToBytes(b64url: string): Uint8Array {
  const b64 = b64url.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(b64), c => c.charCodeAt(0));
}

function importPrivateKey(seed: Uint8Array, extractable = false) {
  return crypto.subtle.importKey("pkcs8", mergeBuffers([PKCS8_HEADER, seed]), WEBCRYPTO_ED25519, extractable, ["sign"]);
}

function importPublicKey(publicKey: Uint8Array) {
  return crypto.subtle.importKey("spki", mergeBuffers([SPKI_HEADER, publicKey]), WEBCRYPTO_ED25519, false, ["verify"]);
}

export const ED25519: SignatureAlgorithmImplementation = {
  lengths: { privateKey: 32, publicKey: 32, signature: 64 },

  generatePrivateKey(){
    return crypto.getRandomValues(new Uint8Array(32));
  },

  async publicKey(seed){
    const jwk = await crypto.subtle.exportKey("jwk", await importPrivateKey(seed, true)) as { x: string };
    return base64urlToBytes(jwk.x);
  },

  async sign(seed, message){
    const signature = await crypto.subtle.sign(
      WEBCRYPTO_ED25519, await importPrivateKey(seed), message as Uint8Array<ArrayBuffer>,
    );
    return new Uint8Array(signature);
  },

  async verify(publicKey, signature, message){
    return crypto.subtle.verify(
      WEBCRYPTO_ED25519, await importPublicKey(publicKey),
      signature as Uint8Array<ArrayBuffer>, message as Uint8Array<ArrayBuffer>,
    );
  },
};
