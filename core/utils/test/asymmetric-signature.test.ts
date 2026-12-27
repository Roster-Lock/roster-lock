import { describe, expect, it } from "vitest";
import { SIGNATURE_ASYMMETRIC, parseSignatureKey } from "../src/crypto/signature/asymmetric";

// Mirrors keys_name_their_algorithm_untagged_meaning_ed25519 in
// native/rust/core/src/crypto.rs.
describe("asymmetric signature keys", () => {
  it("signs and verifies with an untagged (Ed25519) key pair", async () => {
    const keys = await SIGNATURE_ASYMMETRIC.generateKeyPair();
    expect(keys.publicVerificationKey).toMatch(/^[0-9a-f]{64}$/);
    const signature = await SIGNATURE_ASYMMETRIC.createSignature(keys.privateSigningKey, { a: 1 });
    expect(signature).toMatch(/^[0-9a-f]{128}$/);
    expect(await SIGNATURE_ASYMMETRIC.verifySignature(keys.publicVerificationKey, signature, { a: 1 })).toBe(true);
    expect(await SIGNATURE_ASYMMETRIC.verifySignature(keys.publicVerificationKey, signature, { a: 2 })).toBe(false);
    expect(parseSignatureKey(keys.publicVerificationKey)).toEqual({ algorithm: "ed25519", keyHex: keys.publicVerificationKey });
  });

  it("rejects an explicit ed25519 tag, so each key has one spelling", async () => {
    const keys = await SIGNATURE_ASYMMETRIC.generateKeyPair();
    const signature = await SIGNATURE_ASYMMETRIC.createSignature(keys.privateSigningKey, { a: 1 });
    type Pub = typeof keys.publicVerificationKey;
    type Priv = typeof keys.privateSigningKey;
    expect(() => parseSignatureKey(`ed25519:${keys.publicVerificationKey}`)).toThrow(/without a tag/);
    expect(await SIGNATURE_ASYMMETRIC.verifySignature(`ed25519:${keys.publicVerificationKey}` as Pub, signature, { a: 1 })).toBe(false);
    await expect(SIGNATURE_ASYMMETRIC.createSignature(`ed25519:${keys.privateSigningKey}` as Priv, { a: 1 })).rejects.toThrow(/without a tag/);
  });

  it("refuses unknown algorithms rather than guessing", async () => {
    const keys = await SIGNATURE_ASYMMETRIC.generateKeyPair();
    const signature = await SIGNATURE_ASYMMETRIC.createSignature(keys.privateSigningKey, { a: 1 });
    type Pub = typeof keys.publicVerificationKey;
    type Priv = typeof keys.privateSigningKey;
    expect(() => parseSignatureKey(`mldsa44:${keys.publicVerificationKey}`)).toThrow(/unsupported signature algorithm "mldsa44"/);
    expect(await SIGNATURE_ASYMMETRIC.verifySignature(`mldsa44:${keys.publicVerificationKey}` as Pub, signature, { a: 1 })).toBe(false);
    await expect(SIGNATURE_ASYMMETRIC.createSignature(`mldsa44:${keys.privateSigningKey}` as Priv, { a: 1 })).rejects.toThrow(/unsupported/);
  });
});
