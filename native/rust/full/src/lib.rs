//! Roster Lock room client with bundled I/O. So far this re-exports
//! `roster-lock-core` and holds the conformance adapter; the WebSocket,
//! piece store, plugins and C ABI come next (docs/v2/rust-sdk.md).

pub use roster_lock_core as core;
pub use roster_lock_plugins as plugins;

#[cfg(feature = "relay-client")]
pub mod relay_client;

/// A fresh random 12-byte AES-GCM IV from the OS.
pub fn random_iv() -> [u8; 12] {
    let mut iv = [0u8; 12];
    getrandom::getrandom(&mut iv).expect("the OS random number generator failed");
    iv
}
