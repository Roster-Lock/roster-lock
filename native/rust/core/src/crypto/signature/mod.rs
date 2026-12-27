//! Signatures over canonical JSON. A key names its algorithm - `tag:hex`, or
//! untagged hex for Ed25519 - and the algorithm always comes from the key,
//! never from the signature, so a verifier can't be talked into a different
//! one. This module spells keys and picks the algorithm; each algorithm's
//! module works on raw bytes. Mirrors core/utils/src/crypto/signature/asymmetric.

mod ed25519;
mod ed25519_mldsa44;

use crate::canonical_json;
use crate::Error;
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignatureAlgorithm {
    /// RFC 8032 (see ed25519.rs). Written untagged or `ed25519:`.
    Ed25519,
    /// The post-quantum hybrid (see ed25519_mldsa44.rs), `ed25519-mldsa44:`.
    Ed25519MlDsa44,
}

/// The algorithm new machine keys use.
pub const DEFAULT_SIGNATURE_ALGORITHM: SignatureAlgorithm = SignatureAlgorithm::Ed25519MlDsa44;

struct Lengths {
    private_key: usize,
    public_key: usize,
    signature: usize,
}

impl SignatureAlgorithm {
    /// The tag a key of this algorithm is written with (before the `:`).
    pub fn tag(self) -> &'static str {
        match self {
            SignatureAlgorithm::Ed25519 => "ed25519",
            SignatureAlgorithm::Ed25519MlDsa44 => "ed25519-mldsa44",
        }
    }

    fn from_tag(tag: &str) -> Option<Self> {
        [
            SignatureAlgorithm::Ed25519,
            SignatureAlgorithm::Ed25519MlDsa44,
        ]
        .into_iter()
        .find(|algorithm| algorithm.tag() == tag)
    }

    fn lengths(self) -> Lengths {
        match self {
            SignatureAlgorithm::Ed25519 => Lengths {
                private_key: ed25519::PRIVATE_KEY_LENGTH,
                public_key: ed25519::PUBLIC_KEY_LENGTH,
                signature: ed25519::SIGNATURE_LENGTH,
            },
            SignatureAlgorithm::Ed25519MlDsa44 => Lengths {
                private_key: ed25519_mldsa44::PRIVATE_KEY_LENGTH,
                public_key: ed25519_mldsa44::PUBLIC_KEY_LENGTH,
                signature: ed25519_mldsa44::SIGNATURE_LENGTH,
            },
        }
    }

    /// How many random bytes a new private key takes.
    pub fn private_key_length(self) -> usize {
        self.lengths().private_key
    }

    fn public_key(self, private_key: &[u8]) -> Result<Vec<u8>, Error> {
        match self {
            SignatureAlgorithm::Ed25519 => ed25519::public_key(private_key),
            SignatureAlgorithm::Ed25519MlDsa44 => ed25519_mldsa44::public_key(private_key),
        }
    }

    fn sign(self, private_key: &[u8], message: &[u8]) -> Result<Vec<u8>, Error> {
        match self {
            SignatureAlgorithm::Ed25519 => ed25519::sign(private_key, message),
            SignatureAlgorithm::Ed25519MlDsa44 => ed25519_mldsa44::sign(private_key, message),
        }
    }

    fn verify(self, public_key: &[u8], signature: &[u8], message: &[u8]) -> bool {
        match self {
            SignatureAlgorithm::Ed25519 => ed25519::verify(public_key, signature, message),
            SignatureAlgorithm::Ed25519MlDsa44 => {
                ed25519_mldsa44::verify(public_key, signature, message)
            }
        }
    }

    /// The key spelling for this algorithm's key bytes.
    fn spell(self, bytes: &[u8], tagged: bool) -> String {
        if self == SignatureAlgorithm::Ed25519 && !tagged {
            hex::encode(bytes)
        } else {
            format!("{}:{}", self.tag(), hex::encode(bytes))
        }
    }
}

/// A (public or private) signature key split into its algorithm and its key
/// material's hex.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ParsedSignatureKey<'a> {
    pub algorithm: SignatureAlgorithm,
    pub key_hex: &'a str,
    /// Whether the key was written with its tag. Ed25519 may be either
    /// (`ed25519:<hex>` or plain hex); every other algorithm is always tagged.
    pub tagged: bool,
}

pub fn parse_signature_key(key: &str) -> Result<ParsedSignatureKey<'_>, Error> {
    let Some((tag, key_hex)) = key.split_once(':') else {
        return Ok(ParsedSignatureKey {
            algorithm: SignatureAlgorithm::Ed25519,
            key_hex: key,
            tagged: false,
        });
    };
    let algorithm = SignatureAlgorithm::from_tag(tag)
        .ok_or_else(|| Error::new(format!("unsupported signature algorithm \"{tag}\"")))?;
    Ok(ParsedSignatureKey {
        algorithm,
        key_hex,
        tagged: true,
    })
}

fn bytes_of_length(hex_string: &str, length: usize, what: &str) -> Result<Vec<u8>, Error> {
    let bytes = hex::decode(hex_string).map_err(|_| Error::new(format!("{what} isn't hex")))?;
    if bytes.len() != length {
        return Err(Error::new(format!("{what} must be {length} bytes")));
    }
    Ok(bytes)
}

fn parse_private_key(private_key: &str) -> Result<(ParsedSignatureKey<'_>, Vec<u8>), Error> {
    let parsed = parse_signature_key(private_key)?;
    let bytes = bytes_of_length(
        parsed.key_hex,
        parsed.algorithm.lengths().private_key,
        "private key",
    )?;
    Ok((parsed, bytes))
}

/// A private key from `algorithm.private_key_length()` random bytes - the
/// caller supplies them, this crate does no I/O. Ed25519 keys come out
/// untagged.
pub fn private_key_from_random(
    algorithm: SignatureAlgorithm,
    random: &[u8],
) -> Result<String, Error> {
    if random.len() != algorithm.private_key_length() {
        return Err(Error::new(format!(
            "a private key takes {} random bytes",
            algorithm.private_key_length()
        )));
    }
    Ok(algorithm.spell(random, false))
}

/// The private key's signature of utf8(canonical(message)), as hex, in the
/// key's algorithm. Deterministic: the same key and message always give the
/// same signature, in TS too.
pub fn sign(private_key: &str, message: &Value) -> Result<String, Error> {
    let (parsed, bytes) = parse_private_key(private_key)?;
    let signature = parsed
        .algorithm
        .sign(&bytes, canonical_json::to_string(message).as_bytes())?;
    Ok(hex::encode(signature))
}

/// The public key for a private key, in the same algorithm and spelling.
pub fn public_key_hex(private_key: &str) -> Result<String, Error> {
    let (parsed, bytes) = parse_private_key(private_key)?;
    let public_key = parsed.algorithm.public_key(&bytes)?;
    Ok(parsed.algorithm.spell(&public_key, parsed.tagged))
}

/// Whether `signature_hex` is `public_key`'s signature of canonical(message),
/// in the key's algorithm. Malformed or unsupported keys and malformed
/// signatures are simply invalid, as in the TS version.
pub fn verify(public_key: &str, signature_hex: &str, message: &Value) -> bool {
    let Ok(parsed) = parse_signature_key(public_key) else {
        return false;
    };
    let lengths = parsed.algorithm.lengths();
    let Ok(public_key) = bytes_of_length(parsed.key_hex, lengths.public_key, "public key") else {
        return false;
    };
    let Ok(signature) = bytes_of_length(signature_hex, lengths.signature, "signature") else {
        return false;
    };
    parsed.algorithm.verify(
        &public_key,
        &signature,
        canonical_json::to_string(message).as_bytes(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::room_auth_message;
    use serde_json::json;
    use sha2::{Digest, Sha256};

    #[test]
    fn signs_and_verifies_canonical_json() {
        let private = "11".repeat(32);
        let public = public_key_hex(&private).unwrap();
        assert_eq!(public.len(), 64);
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
        assert_eq!(
            sign(HYBRID_PRIVATE, &message).unwrap(),
            signature,
            "deterministic"
        );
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
        assert!(!verify(
            &public,
            &signature[..signature.len() - 2],
            &message
        ));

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
        assert_eq!(
            sha256_hex(&signature),
            "38a69be22e60797f9d94476e720ee74e9217b9b84445bfc903474ba520d2de69",
            "signature"
        );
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
    fn ed25519_may_be_tagged_explicitly_keeping_the_spelling() {
        let private = "11".repeat(32);
        let public = public_key_hex(&private).unwrap();
        assert_eq!(
            parse_signature_key(&public).unwrap(),
            ParsedSignatureKey {
                algorithm: SignatureAlgorithm::Ed25519,
                key_hex: &public,
                tagged: false
            }
        );
        let tagged_private = format!("ed25519:{private}");
        let tagged_public = public_key_hex(&tagged_private).unwrap();
        assert_eq!(tagged_public, format!("ed25519:{public}"));
        assert_eq!(
            parse_signature_key(&tagged_public).unwrap(),
            ParsedSignatureKey {
                algorithm: SignatureAlgorithm::Ed25519,
                key_hex: &public,
                tagged: true
            }
        );
        let message = json!({ "a": 1 });
        let signature = sign(&tagged_private, &message).unwrap();
        assert_eq!(signature, sign(&private, &message).unwrap());
        assert!(verify(&tagged_public, &signature, &message));
        assert!(verify(&public, &signature, &message));
    }

    #[test]
    fn unknown_algorithms_are_refused_not_guessed_at() {
        let private = "11".repeat(32);
        let public = public_key_hex(&private).unwrap();
        let message = json!({ "a": 1 });
        let signature = sign(&private, &message).unwrap();
        let unknown = format!("mldsa44:{public}");
        assert!(parse_signature_key(&unknown)
            .unwrap_err()
            .to_string()
            .contains("unsupported signature algorithm \"mldsa44\""));
        assert!(!verify(&unknown, &signature, &message));
        assert!(public_key_hex(&format!("mldsa44:{private}")).is_err());
    }
}
