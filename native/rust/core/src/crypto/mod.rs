//! Crypto primitives (room protocol 2.3): signatures over canonical JSON
//! (Ed25519, or the post-quantum hybrid Ed25519 + ML-DSA-44 - keys name their
//! algorithm), and AES-256-GCM with a key commitment for the selection commits.

mod signature;

pub use signature::{
    parse_signature_key, private_key_from_random, public_key_hex, sign, verify, ParsedSignatureKey,
    SignatureAlgorithm, DEFAULT_SIGNATURE_ALGORITHM,
};

use crate::canonical_json;
use crate::Error;
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

fn hex_bytes<const N: usize>(hex_string: &str, what: &str) -> Result<[u8; N], Error> {
    let bytes = hex::decode(hex_string).map_err(|_| Error::new(format!("{what} isn't hex")))?;
    bytes
        .try_into()
        .map_err(|_| Error::new(format!("{what} must be {N} bytes")))
}

/// Bytes as lowercase hex.
pub fn hex_encode(bytes: &[u8]) -> String {
    hex::encode(bytes)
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
}
