//! Ed25519 (RFC 8032). The private key is the 32-byte seed, the public key 32
//! bytes, a signature 64 bytes. Callers check lengths (signature/mod.rs).

use crate::Error;
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};

pub const PRIVATE_KEY_LENGTH: usize = 32;
pub const PUBLIC_KEY_LENGTH: usize = 32;
pub const SIGNATURE_LENGTH: usize = 64;

fn signing_key(private_key: &[u8]) -> Result<SigningKey, Error> {
    let seed: [u8; PRIVATE_KEY_LENGTH] = private_key
        .try_into()
        .map_err(|_| Error::new("an Ed25519 private key is 32 bytes"))?;
    Ok(SigningKey::from_bytes(&seed))
}

pub fn public_key(private_key: &[u8]) -> Result<Vec<u8>, Error> {
    Ok(signing_key(private_key)?
        .verifying_key()
        .to_bytes()
        .to_vec())
}

pub fn sign(private_key: &[u8], message: &[u8]) -> Result<Vec<u8>, Error> {
    Ok(signing_key(private_key)?.sign(message).to_bytes().to_vec())
}

pub fn verify(public_key: &[u8], signature: &[u8], message: &[u8]) -> bool {
    let Ok(public_key) = <[u8; PUBLIC_KEY_LENGTH]>::try_from(public_key) else {
        return false;
    };
    let Ok(signature) = <[u8; SIGNATURE_LENGTH]>::try_from(signature) else {
        return false;
    };
    let Ok(key) = VerifyingKey::from_bytes(&public_key) else {
        return false;
    };
    key.verify(message, &Signature::from_bytes(&signature))
        .is_ok()
}
