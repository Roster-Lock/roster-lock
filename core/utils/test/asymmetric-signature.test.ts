import { describe, expect, it } from "vitest";
import { SIGNATURE_ASYMMETRIC, parseSignatureKey } from "../src/crypto/signature/asymmetric";
import { createShaFromString } from "../src/crypto/sha";
import { hexToUint8Array, uint8ArrayToHex } from "../src/string";

// Mirrors the tests in native/rust/core/src/crypto.rs.
describe("asymmetric signature keys", () => {
  it("signs and verifies with an untagged (Ed25519) key pair", async () => {
    const keys = await SIGNATURE_ASYMMETRIC.generateKeyPair("ed25519");
    expect(keys.publicVerificationKey).toMatch(/^[0-9a-f]{64}$/);
    const signature = await SIGNATURE_ASYMMETRIC.createSignature(keys.privateSigningKey, { a: 1 });
    expect(signature).toMatch(/^[0-9a-f]{128}$/);
    expect(await SIGNATURE_ASYMMETRIC.verifySignature(keys.publicVerificationKey, signature, { a: 1 })).toBe(true);
    expect(await SIGNATURE_ASYMMETRIC.verifySignature(keys.publicVerificationKey, signature, { a: 2 })).toBe(false);
    expect(parseSignatureKey(keys.publicVerificationKey)).toEqual({ algorithm: "ed25519", keyHex: keys.publicVerificationKey, tagged: false });
  });

  it("takes Ed25519 explicitly tagged too, keeping the spelling", async () => {
    const keys = await SIGNATURE_ASYMMETRIC.generateKeyPair("ed25519", { tagged: true });
    expect(keys.privateSigningKey).toMatch(/^ed25519:[0-9a-f]{64}$/);
    expect(keys.publicVerificationKey).toMatch(/^ed25519:[0-9a-f]{64}$/);
    expect(parseSignatureKey(keys.publicVerificationKey)).toEqual({
      algorithm: "ed25519", keyHex: keys.publicVerificationKey.slice("ed25519:".length), tagged: true,
    });
    const signature = await SIGNATURE_ASYMMETRIC.createSignature(keys.privateSigningKey, { a: 1 });
    expect(await SIGNATURE_ASYMMETRIC.verifySignature(keys.publicVerificationKey, signature, { a: 1 })).toBe(true);
    // The same key material untagged verifies the same signature.
    type Pub = typeof keys.publicVerificationKey;
    const untagged = keys.publicVerificationKey.slice("ed25519:".length) as Pub;
    expect(await SIGNATURE_ASYMMETRIC.verifySignature(untagged, signature, { a: 1 })).toBe(true);
  });

  it("refuses unknown algorithms rather than guessing", async () => {
    const keys = await SIGNATURE_ASYMMETRIC.generateKeyPair("ed25519");
    const signature = await SIGNATURE_ASYMMETRIC.createSignature(keys.privateSigningKey, { a: 1 });
    type Pub = typeof keys.publicVerificationKey;
    type Priv = typeof keys.privateSigningKey;
    expect(() => parseSignatureKey(`mldsa44:${keys.publicVerificationKey}`)).toThrow(/unsupported signature algorithm "mldsa44"/);
    expect(await SIGNATURE_ASYMMETRIC.verifySignature(`mldsa44:${keys.publicVerificationKey}` as Pub, signature, { a: 1 })).toBe(false);
    await expect(SIGNATURE_ASYMMETRIC.createSignature(`mldsa44:${keys.privateSigningKey}` as Priv, { a: 1 })).rejects.toThrow(/unsupported/);
  });

  type Priv = Awaited<ReturnType<typeof SIGNATURE_ASYMMETRIC.generateKeyPair>>["privateSigningKey"];
  // The shared vector, also in native/rust/core/src/crypto.rs.
  const HYBRID_PRIVATE = `ed25519-mldsa44:${"11".repeat(32)}${"22".repeat(32)}` as Priv;

  it("makes post-quantum hybrid keys by default", async () => {
    const keys = await SIGNATURE_ASYMMETRIC.generateKeyPair();
    expect(parseSignatureKey(keys.privateSigningKey).algorithm).toBe("ed25519-mldsa44");
    expect(keys.publicVerificationKey).toMatch(/^ed25519-mldsa44:[0-9a-f]{2688}$/);
    expect(await SIGNATURE_ASYMMETRIC.publicKeyFor(keys.privateSigningKey)).toBe(keys.publicVerificationKey);
  });

  it("signs and verifies hybrid keys with both halves", async () => {
    const publicKey = await SIGNATURE_ASYMMETRIC.publicKeyFor(HYBRID_PRIVATE);
    const message = { service: "room-ws", roomId: "room", publicKey, timestamp: 1765000000000 };
    const signature = await SIGNATURE_ASYMMETRIC.createSignature(HYBRID_PRIVATE, message);
    expect(signature).toMatch(/^[0-9a-f]{4968}$/);
    expect(await SIGNATURE_ASYMMETRIC.createSignature(HYBRID_PRIVATE, message)).toBe(signature);
    expect(await SIGNATURE_ASYMMETRIC.verifySignature(publicKey, signature, message)).toBe(true);
    expect(await SIGNATURE_ASYMMETRIC.verifySignature(publicKey, signature, { other: true })).toBe(false);

    const flip = (at: number) => {
      const bytes = hexToUint8Array(signature);
      bytes[at] ^= 1;
      return uint8ArrayToHex(bytes);
    };
    expect(await SIGNATURE_ASYMMETRIC.verifySignature(publicKey, flip(0), message)).toBe(false);
    expect(await SIGNATURE_ASYMMETRIC.verifySignature(publicKey, flip(64 + 100), message)).toBe(false);
    expect(await SIGNATURE_ASYMMETRIC.verifySignature(publicKey, signature.slice(0, -2), message)).toBe(false);

    // The Ed25519 half doesn't pass as a plain Ed25519 signature.
    type Pub = typeof publicKey;
    const ed25519Public = publicKey.slice("ed25519-mldsa44:".length, "ed25519-mldsa44:".length + 64) as Pub;
    expect(await SIGNATURE_ASYMMETRIC.verifySignature(ed25519Public, signature.slice(0, 128), message)).toBe(false);
  });

  it("gives the same hybrid bytes as the Rust implementation", async () => {
    const publicKey = await SIGNATURE_ASYMMETRIC.publicKeyFor(HYBRID_PRIVATE);
    const signature = await SIGNATURE_ASYMMETRIC.createSignature(HYBRID_PRIVATE, { b: [1, 2], a: "x" });
    expect(await createShaFromString(publicKey)).toBe("847d136c2cbe7da02e9b7277cf673a3c1c7643997967c9ba1deb4b5861e91b0f");
    expect(await createShaFromString(signature)).toBe("38a69be22e60797f9d94476e720ee74e9217b9b84445bfc903474ba520d2de69");
  });
});
