//! Ed25519 and ML-DSA-44 (FIPS 204) together. Both halves sign
//! `DOMAIN || message` and both must verify, so it holds as long as either
//! algorithm does - ML-DSA against a quantum computer, Ed25519 against a flaw
//! in ML-DSA or its young implementations.
//!
//! Private key: Ed25519 seed (32) || ML-DSA seed (32, FIPS 204 KeyGen_internal's xi).
//! Public key: Ed25519 (32) || ML-DSA-44 (1312).
//! Signature: Ed25519 (64) || ML-DSA-44 (2420, deterministic, empty context).
//!
//! Mirrors core/utils/src/crypto/signature/asymmetric/ed25519-mldsa44.ts.

use super::ed25519;
use crate::Error;
use ml_dsa::{EncodedSignature, EncodedVerifyingKey, MlDsa44, Seed, SigningKey, VerifyingKey};

pub const PRIVATE_KEY_LENGTH: usize = ed25519::PRIVATE_KEY_LENGTH + 32;
pub const PUBLIC_KEY_LENGTH: usize = ed25519::PUBLIC_KEY_LENGTH + 1312;
pub const SIGNATURE_LENGTH: usize = ed25519::SIGNATURE_LENGTH + 2420;

/// What the halves sign in front of the message. It keeps the Ed25519 half
/// from passing as a plain Ed25519 signature of the message.
pub const DOMAIN: &[u8] = b"roster-lock/ed25519-mldsa44\0";

fn signed_message(message: &[u8]) -> Vec<u8> {
    [DOMAIN, message].concat()
}

/// The Ed25519 seed and the ML-DSA signing key.
fn split_private_key(private_key: &[u8]) -> Result<(&[u8], SigningKey<MlDsa44>), Error> {
    if private_key.len() != PRIVATE_KEY_LENGTH {
        return Err(Error::new("an ed25519-mldsa44 private key is 64 bytes"));
    }
    let (ed25519_seed, mldsa_seed) = private_key.split_at(ed25519::PRIVATE_KEY_LENGTH);
    let mldsa_seed = Seed::try_from(mldsa_seed).expect("32 bytes");
    Ok((ed25519_seed, SigningKey::from_seed(&mldsa_seed)))
}

pub fn public_key(private_key: &[u8]) -> Result<Vec<u8>, Error> {
    let (ed25519_seed, mldsa) = split_private_key(private_key)?;
    let mldsa_public = mldsa.expanded_key().verifying_key().encode();
    Ok([
        ed25519::public_key(ed25519_seed)?.as_slice(),
        mldsa_public.as_slice(),
    ]
    .concat())
}

pub fn sign(private_key: &[u8], message: &[u8]) -> Result<Vec<u8>, Error> {
    let (ed25519_seed, mldsa) = split_private_key(private_key)?;
    let signed = signed_message(message);
    let mldsa_signature = mldsa
        .expanded_key()
        .sign_deterministic(&signed, &[])
        .map_err(|_| Error::new("ML-DSA signing failed"))?;
    Ok([
        ed25519::sign(ed25519_seed, &signed)?.as_slice(),
        mldsa_signature.encode().as_slice(),
    ]
    .concat())
}

pub fn verify(public_key: &[u8], signature: &[u8], message: &[u8]) -> bool {
    if public_key.len() != PUBLIC_KEY_LENGTH || signature.len() != SIGNATURE_LENGTH {
        return false;
    }
    let signed = signed_message(message);
    let (ed25519_key, mldsa_key) = public_key.split_at(ed25519::PUBLIC_KEY_LENGTH);
    let (ed25519_signature, mldsa_signature) = signature.split_at(ed25519::SIGNATURE_LENGTH);
    let ed25519_ok = ed25519::verify(ed25519_key, ed25519_signature, &signed);
    let Ok(mldsa_key) = EncodedVerifyingKey::<MlDsa44>::try_from(mldsa_key) else {
        return false;
    };
    let Ok(mldsa_signature) = EncodedSignature::<MlDsa44>::try_from(mldsa_signature) else {
        return false;
    };
    let Some(mldsa_signature) = ml_dsa::Signature::decode(&mldsa_signature) else {
        return false;
    };
    let mldsa_ok = VerifyingKey::<MlDsa44>::decode(&mldsa_key).verify_with_context(
        &signed,
        &[],
        &mldsa_signature,
    );
    ed25519_ok && mldsa_ok
}
