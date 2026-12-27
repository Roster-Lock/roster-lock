//! Crypto primitives (room protocol 2.3): signatures over canonical JSON
//! (Ed25519, with keys that name their algorithm so a post-quantum one can be
//! added), and AES-256-GCM with a key commitment for the selection commits.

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
    /// RFC 8032. The key is untagged hex: 32 raw bytes (64 hex characters).
    Ed25519,
}

/// Splits a (public or private) signature key into its algorithm and its key
/// material's hex. Ed25519 is the default and is written untagged; any other
/// algorithm is written `tag:hex` (a post-quantum ML-DSA key, when one is
/// added). An explicit `ed25519:` is rejected so each key has exactly one
/// spelling - keys are identities. No tagged algorithm is supported yet.
pub fn parse_signature_key(key: &str) -> Result<(SignatureAlgorithm, &str), Error> {
    match key.split_once(':') {
        None => Ok((SignatureAlgorithm::Ed25519, key)),
        Some(("ed25519", _)) => Err(Error::new(
            "Ed25519 keys are written without a tag (not \"ed25519:...\")",
        )),
        Some((tag, _)) => Err(Error::new(format!(
            "unsupported signature algorithm \"{tag}\""
        ))),
    }
}

fn ed25519_signing_key(private_key_hex: &str) -> Result<SigningKey, Error> {
    Ok(SigningKey::from_bytes(&hex_bytes::<32>(
        private_key_hex,
        "private key",
    )?))
}

/// The private key's signature of utf8(canonical(message)), as hex. For an
/// (untagged) Ed25519 key: the raw 32 bytes in hex, a 64-byte signature.
pub fn sign(private_key: &str, message: &Value) -> Result<String, Error> {
    let message = canonical_json::to_string(message);
    match parse_signature_key(private_key)? {
        (SignatureAlgorithm::Ed25519, key_hex) => {
            let signature = ed25519_signing_key(key_hex)?.sign(message.as_bytes());
            Ok(hex::encode(signature.to_bytes()))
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
    }
}

/// Whether `signature_hex` is `public_key`'s signature of canonical(message),
/// in the key's algorithm. Malformed or unsupported keys and malformed
/// signatures are simply invalid, as in the TS version.
pub fn verify(public_key: &str, signature_hex: &str, message: &Value) -> bool {
    match parse_signature_key(public_key) {
        Ok((SignatureAlgorithm::Ed25519, key_hex)) => {
            verify_ed25519(key_hex, signature_hex, message)
        }
        Err(_) => false,
    }
}

fn verify_ed25519(public_key_hex: &str, signature_hex: &str, message: &Value) -> bool {
    let Ok(public_key) = hex_bytes::<32>(public_key_hex, "public key") else {
        return false;
    };
    let Ok(signature) = hex_bytes::<64>(signature_hex, "signature") else {
        return false;
    };
    let Ok(key) = VerifyingKey::from_bytes(&public_key) else {
        return false;
    };
    key.verify(
        canonical_json::to_string(message).as_bytes(),
        &Signature::from_bytes(&signature),
    )
    .is_ok()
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
