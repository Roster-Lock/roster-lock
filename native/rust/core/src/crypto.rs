//! Crypto primitives (room protocol 2.3): signatures over canonical JSON
//! (Ed25519, or the post-quantum hybrid Ed25519 + ML-DSA-44 - keys name their
//! algorithm), and AES-256-GCM with a key commitment for the selection commits.

use crate::canonical_json;
use crate::Error;
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

fn hex_bytes<const N: usize>(hex_string: &str, what: &str) -> Result<[u8; N], Error> {
    let bytes = hex::decode(hex_string).map_err(|_| Error::new(format!("{what} isn't hex")))?;
    bytes
        .try_into()
        .map_err(|_| Error::new(format!("{what} must be {N} bytes")))
}

/// The signature algorithm a key names. The algorithm comes from the key, never
/// from the signature, so a verifier can't be talked into a different one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignatureAlgorithm {
    /// RFC 8032. Untagged hex: a 32-byte key (the private key is the seed),
    /// a 64-byte signature.
    Ed25519,
    /// Ed25519 and ML-DSA-44 (FIPS 204) together, tagged `ed25519-mldsa44:`.
    /// Both halves sign `HYBRID_DOMAIN || utf8(canonical(message))` and both
    /// must verify, so it holds as long as either algorithm does - ML-DSA
    /// against a quantum computer, Ed25519 against a flaw in ML-DSA or its
    /// young implementations. Private key: Ed25519 seed (32) || ML-DSA seed
    /// (32, FIPS 204 KeyGen_internal's xi). Public key: Ed25519 (32) ||
    /// ML-DSA-44 (1312). Signature: Ed25519 (64) || ML-DSA-44 (2420, the
    /// deterministic variant, empty context). All hex.
    Ed25519MlDsa44,
}

/// The tag a hybrid key starts with (before the `:`).
pub const ED25519_MLDSA44_TAG: &str = "ed25519-mldsa44";
/// What a hybrid key's halves sign in front of the message. It keeps the
/// Ed25519 half from passing as a plain Ed25519 signature of the message.
pub const HYBRID_DOMAIN: &[u8] = b"roster-lock/ed25519-mldsa44\0";

const MLDSA44_PUBLIC_KEY_LENGTH: usize = 1312;
const MLDSA44_SIGNATURE_LENGTH: usize = 2420;

impl SignatureAlgorithm {
    /// How many random bytes a new private key takes.
    pub fn private_key_length(self) -> usize {
        match self {
            SignatureAlgorithm::Ed25519 => 32,
            SignatureAlgorithm::Ed25519MlDsa44 => 64,
        }
    }

    /// The key spelling for this algorithm's key material.
    fn spell(self, key_hex: String) -> String {
        match self {
            SignatureAlgorithm::Ed25519 => key_hex,
            SignatureAlgorithm::Ed25519MlDsa44 => format!("{ED25519_MLDSA44_TAG}:{key_hex}"),
        }
    }
}

/// The algorithm new machine keys use.
pub const DEFAULT_SIGNATURE_ALGORITHM: SignatureAlgorithm = SignatureAlgorithm::Ed25519MlDsa44;

/// Splits a (public or private) signature key into its algorithm and its key
/// material's hex. Ed25519 is written untagged; any other algorithm is
/// `tag:hex`. An explicit `ed25519:` is rejected so each key has exactly one
/// spelling - keys are identities.
pub fn parse_signature_key(key: &str) -> Result<(SignatureAlgorithm, &str), Error> {
    match key.split_once(':') {
        None => Ok((SignatureAlgorithm::Ed25519, key)),
        Some(("ed25519", _)) => Err(Error::new(
            "Ed25519 keys are written without a tag (not \"ed25519:...\")",
        )),
        Some((ED25519_MLDSA44_TAG, key_hex)) => Ok((SignatureAlgorithm::Ed25519MlDsa44, key_hex)),
        Some((tag, _)) => Err(Error::new(format!(
            "unsupported signature algorithm \"{tag}\""
        ))),
    }
}

/// A private key from `algorithm.private_key_length()` random bytes - the
/// caller supplies them, this crate does no I/O.
pub fn private_key_from_random(algorithm: SignatureAlgorithm, random: &[u8]) -> Result<String, Error> {
    if random.len() != algorithm.private_key_length() {
        return Err(Error::new(format!(
            "a private key takes {} random bytes",
            algorithm.private_key_length()
        )));
    }
    Ok(algorithm.spell(hex::encode(random)))
}

fn ed25519_signing_key(private_key_hex: &str) -> Result<SigningKey, Error> {
    Ok(SigningKey::from_bytes(&hex_bytes::<32>(
        private_key_hex,
        "private key",
    )?))
}

struct HybridSigningKey {
    ed25519: SigningKey,
    mldsa44: ml_dsa::SigningKey<ml_dsa::MlDsa44>,
}

fn hybrid_signing_key(private_key_hex: &str) -> Result<HybridSigningKey, Error> {
    let bytes = hex_bytes::<64>(private_key_hex, "private key")?;
    let (ed25519_seed, mldsa_seed) = bytes.split_at(32);
    let ed25519_seed: [u8; 32] = ed25519_seed.try_into().expect("32 bytes");
    let mldsa_seed = ml_dsa::Seed::try_from(mldsa_seed).expect("32 bytes");
    Ok(HybridSigningKey {
        ed25519: SigningKey::from_bytes(&ed25519_seed),
        mldsa44: ml_dsa::SigningKey::from_seed(&mldsa_seed),
    })
}

fn hybrid_message(message: &str) -> Vec<u8> {
    [HYBRID_DOMAIN, message.as_bytes()].concat()
}

/// The private key's signature of utf8(canonical(message)), as hex, in the
/// key's algorithm (see SignatureAlgorithm). Deterministic: the same key and
/// message always give the same signature, in TS too.
pub fn sign(private_key: &str, message: &Value) -> Result<String, Error> {
    let message = canonical_json::to_string(message);
    match parse_signature_key(private_key)? {
        (SignatureAlgorithm::Ed25519, key_hex) => {
            let signature = ed25519_signing_key(key_hex)?.sign(message.as_bytes());
            Ok(hex::encode(signature.to_bytes()))
        }
        (SignatureAlgorithm::Ed25519MlDsa44, key_hex) => {
            let key = hybrid_signing_key(key_hex)?;
            let message = hybrid_message(&message);
            let ed25519 = key.ed25519.sign(&message);
            let mldsa44 = key
                .mldsa44
                .expanded_key()
                .sign_deterministic(&message, &[])
                .map_err(|_| Error::new("ML-DSA signing failed"))?;
            Ok(format!(
                "{}{}",
                hex::encode(ed25519.to_bytes()),
                hex::encode(mldsa44.encode())
            ))
        }
    }
}

/// Bytes as lowercase hex.
pub fn hex_encode(bytes: &[u8]) -> String {
    hex::encode(bytes)
}

/// The public key for a private key, in the same algorithm and spelling.
pub fn public_key_hex(private_key: &str) -> Result<String, Error> {
    match parse_signature_key(private_key)? {
        (SignatureAlgorithm::Ed25519, key_hex) => Ok(hex::encode(
            ed25519_signing_key(key_hex)?.verifying_key().to_bytes(),
        )),
        (algorithm @ SignatureAlgorithm::Ed25519MlDsa44, key_hex) => {
            let key = hybrid_signing_key(key_hex)?;
            Ok(algorithm.spell(format!(
                "{}{}",
                hex::encode(key.ed25519.verifying_key().to_bytes()),
                hex::encode(key.mldsa44.expanded_key().verifying_key().encode())
            )))
        }
    }
}

/// Whether `signature_hex` is `public_key`'s signature of canonical(message),
/// in the key's algorithm. Malformed or unsupported keys and malformed
/// signatures are simply invalid, as in the TS version.
pub fn verify(public_key: &str, signature_hex: &str, message: &Value) -> bool {
    let message = canonical_json::to_string(message);
    match parse_signature_key(public_key) {
        Ok((SignatureAlgorithm::Ed25519, key_hex)) => {
            verify_ed25519(key_hex, signature_hex, message.as_bytes())
        }
        Ok((SignatureAlgorithm::Ed25519MlDsa44, key_hex)) => {
            verify_hybrid(key_hex, signature_hex, &hybrid_message(&message))
        }
        Err(_) => false,
    }
}

fn verify_ed25519(public_key_hex: &str, signature_hex: &str, message: &[u8]) -> bool {
    let Ok(public_key) = hex_bytes::<32>(public_key_hex, "public key") else {
        return false;
    };
    let Ok(signature) = hex_bytes::<64>(signature_hex, "signature") else {
        return false;
    };
    verify_ed25519_bytes(&public_key, &signature, message)
}

fn verify_ed25519_bytes(public_key: &[u8; 32], signature: &[u8; 64], message: &[u8]) -> bool {
    let Ok(key) = VerifyingKey::from_bytes(public_key) else {
        return false;
    };
    key.verify(message, &Signature::from_bytes(signature)).is_ok()
}

fn verify_hybrid(public_key_hex: &str, signature_hex: &str, message: &[u8]) -> bool {
    let Ok(public_key) =
        hex_bytes::<{ 32 + MLDSA44_PUBLIC_KEY_LENGTH }>(public_key_hex, "public key")
    else {
        return false;
    };
    let Ok(signature) =
        hex_bytes::<{ 64 + MLDSA44_SIGNATURE_LENGTH }>(signature_hex, "signature")
    else {
        return false;
    };
    let (ed25519_key, mldsa_key) = public_key.split_at(32);
    let (ed25519_signature, mldsa_signature) = signature.split_at(64);
    let ed25519_ok = verify_ed25519_bytes(
        ed25519_key.try_into().expect("32 bytes"),
        ed25519_signature.try_into().expect("64 bytes"),
        message,
    );
    let Ok(mldsa_key) = ml_dsa::EncodedVerifyingKey::<ml_dsa::MlDsa44>::try_from(mldsa_key) else {
        return false;
    };
    let Ok(mldsa_signature) =
        ml_dsa::EncodedSignature::<ml_dsa::MlDsa44>::try_from(mldsa_signature)
    else {
        return false;
    };
    let Some(mldsa_signature) = ml_dsa::Signature::decode(&mldsa_signature) else {
        return false;
    };
    let mldsa_ok = ml_dsa::VerifyingKey::<ml_dsa::MlDsa44>::decode(&mldsa_key)
        .verify_with_context(message, &[], &mldsa_signature);
    ed25519_ok && mldsa_ok
}

/// The message a machine signs to authenticate on the room routes (protocol 3.2).
pub fn room_auth_message(room_id: &str, public_key_hex: &str, timestamp: i64) -> Value {
    json!({ "service": "room-ws", "roomId": room_id, "publicKey": public_key_hex, "timestamp": timestamp })
}

/// sha256(key bytes) as hex: the key commitment carried by every ciphertext.
/// AES-GCM isn't key-committing - a ciphertext can be built that decrypts
/// under two keys - and these ciphertexts are commit-reveal commitments.
fn key_commitment(key: &[u8; 32]) -> String {
    hex::encode(Sha256::digest(key))
}

/// AES-256-GCM over utf8(canonical(value)), written as
/// `hex(iv):hex(ciphertext || tag):hex(sha256(key))`. The caller supplies a
/// fresh random 12-byte IV - this crate does no I/O, randomness included.
pub fn encrypt_json(key_hex: &str, value: &Value, iv: [u8; 12]) -> Result<String, Error> {
    let key = hex_bytes::<32>(key_hex, "key")?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| Error::new("invalid key"))?;
    let body = cipher
        .encrypt(
            Nonce::from_slice(&iv),
            canonical_json::to_string(value).as_bytes(),
        )
        .map_err(|_| Error::new("encryption failed"))?;
    Ok(format!(
        "{}:{}:{}",
        hex::encode(iv),
        hex::encode(body),
        key_commitment(&key)
    ))
}

/// Reverses `encrypt_json`. Fails if the key doesn't match the ciphertext's
/// key commitment, if authentication fails, or if the plaintext isn't JSON.
pub fn decrypt_json(key_hex: &str, encrypted: &str) -> Result<Value, Error> {
    let parts: Vec<&str> = encrypted.split(':').collect();
    let [iv_hex, body_hex, commitment] = parts[..] else {
        return Err(Error::new(
            "Encrypted value must be iv:ciphertext:keyCommitment",
        ));
    };
    let key = hex_bytes::<32>(key_hex, "key")?;
    if key_commitment(&key) != commitment.to_ascii_lowercase() {
        return Err(Error::new(
            "Key does not match the ciphertext's key commitment",
        ));
    }
    let iv = hex_bytes::<12>(iv_hex, "iv")?;
    let body = hex::decode(body_hex).map_err(|_| Error::new("ciphertext isn't hex"))?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| Error::new("invalid key"))?;
    let plaintext = cipher
        .decrypt(Nonce::from_slice(&iv), body.as_slice())
        .map_err(|_| Error::new("The operation failed for an operation-specific reason"))?;
    serde_json::from_slice(&plaintext)
        .map_err(|e| Error::new(format!("decrypted value isn't JSON: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";

    #[test]
    fn encrypts_and_decrypts_with_a_key_commitment() {
        let value = json!({ "b": [1, 2], "a": "x" });
        let encrypted = encrypt_json(KEY, &value, [7; 12]).unwrap();
        assert_eq!(encrypted.split(':').count(), 3);
        assert_eq!(decrypt_json(KEY, &encrypted).unwrap(), value);
        let other = "ff".repeat(32);
        assert!(decrypt_json(&other, &encrypted)
            .unwrap_err()
            .to_string()
            .contains("key commitment"));
    }

    #[test]
    fn signs_and_verifies_canonical_json() {
        let private = "11".repeat(32);
        let public = hex::encode(
            SigningKey::from_bytes(&[0x11; 32])
                .verifying_key()
                .to_bytes(),
        );
        let message = room_auth_message("room", &public, 1765000000000);
        let signature = sign(&private, &message).unwrap();
        assert!(verify(&public, &signature, &message));
        assert!(!verify(&public, &signature, &json!({ "other": true })));
        assert!(!verify(&public, "zz", &message));
    }

    /// The shared vector: core/utils/test/asymmetric-signature.test.ts checks
    /// the TS implementation gives the same bytes.
    const HYBRID_PRIVATE: &str = concat!(
        "ed25519-mldsa44:",
        "1111111111111111111111111111111111111111111111111111111111111111",
        "2222222222222222222222222222222222222222222222222222222222222222"
    );

    fn sha256_hex(value: &str) -> String {
        hex::encode(Sha256::digest(value.as_bytes()))
    }

    #[test]
    fn hybrid_keys_sign_and_verify_with_both_halves() {
        let public = public_key_hex(HYBRID_PRIVATE).unwrap();
        assert!(public.starts_with("ed25519-mldsa44:"));
        assert_eq!(public.len(), "ed25519-mldsa44:".len() + 2 * (32 + 1312));
        let message = room_auth_message("room", &public, 1765000000000);
        let signature = sign(HYBRID_PRIVATE, &message).unwrap();
        assert_eq!(signature.len(), 2 * (64 + 2420));
        assert_eq!(sign(HYBRID_PRIVATE, &message).unwrap(), signature, "deterministic");
        assert!(verify(&public, &signature, &message));
        assert!(!verify(&public, &signature, &json!({ "other": true })));

        // Either half failing fails the whole signature.
        let flip = |at: usize| {
            let mut bytes = hex::decode(&signature).unwrap();
            bytes[at] ^= 1;
            hex::encode(bytes)
        };
        assert!(!verify(&public, &flip(0), &message), "Ed25519 half");
        assert!(!verify(&public, &flip(64 + 100), &message), "ML-DSA half");
        assert!(!verify(&public, &signature[..signature.len() - 2], &message));

        // The Ed25519 half doesn't pass as a plain Ed25519 signature.
        let ed25519_public = &public["ed25519-mldsa44:".len()..][..64];
        assert!(!verify(ed25519_public, &signature[..128], &message));
    }

    #[test]
    fn hybrid_vector_matches_the_ts_implementation() {
        let public = public_key_hex(HYBRID_PRIVATE).unwrap();
        let signature = sign(HYBRID_PRIVATE, &json!({ "b": [1, 2], "a": "x" })).unwrap();
        assert_eq!(
            sha256_hex(&public),
            "847d136c2cbe7da02e9b7277cf673a3c1c7643997967c9ba1deb4b5861e91b0f",
            "public key"
        );
        assert_eq!(sha256_hex(&signature), "38a69be22e60797f9d94476e720ee74e9217b9b84445bfc903474ba520d2de69", "signature");
    }

    #[test]
    fn private_keys_come_from_the_callers_random_bytes() {
        let ed25519 = private_key_from_random(SignatureAlgorithm::Ed25519, &[0x11; 32]).unwrap();
        assert_eq!(ed25519, "11".repeat(32));
        let hybrid = private_key_from_random(DEFAULT_SIGNATURE_ALGORITHM, &[0x33; 64]).unwrap();
        assert_eq!(hybrid, format!("ed25519-mldsa44:{}", "33".repeat(64)));
        assert!(private_key_from_random(DEFAULT_SIGNATURE_ALGORITHM, &[0; 32]).is_err());
    }

    #[test]
    fn keys_name_their_algorithm_untagged_meaning_ed25519() {
        let private = "11".repeat(32);
        let public = public_key_hex(&private).unwrap();
        let message = json!({ "a": 1 });
        let signature = sign(&private, &message).unwrap();
        assert_eq!(
            parse_signature_key(&public).unwrap(),
            (SignatureAlgorithm::Ed25519, public.as_str())
        );
        // One spelling per key: an explicit ed25519 tag isn't accepted.
        let tagged = format!("ed25519:{public}");
        assert!(parse_signature_key(&tagged).is_err());
        assert!(!verify(&tagged, &signature, &message));
        assert!(sign(&format!("ed25519:{private}"), &message).is_err());
        // Unknown algorithms are refused, not guessed at.
        let unknown = format!("mldsa44:{public}");
        assert!(parse_signature_key(&unknown)
            .unwrap_err()
            .to_string()
            .contains("unsupported signature algorithm \"mldsa44\""));
        assert!(!verify(&unknown, &signature, &message));
        assert!(public_key_hex(&format!("mldsa44:{private}")).is_err());
    }
}
