//! Roster Lock room client logic with no I/O of its own: canonical JSON,
//! crypto, piece version hashing, and what selection scripts can reach (the
//! seeded RNG, piece meta, require lookups), and runSelection. See
//! docs/v2/rust-sdk.md for the design and docs/v2/room-protocol-v1.md for
//! the protocol it implements.

pub mod bridge;
pub mod canonical_json;
pub mod crypto;
pub mod piece_version;
pub mod pieces;
pub mod prng;
pub mod relay;
pub mod room;
pub mod script;
pub mod selection;

/// An error with a human-readable message - what the protocol reports to
/// the relay and the other machines when something fails.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Error(String);

impl Error {
    pub fn new(message: impl Into<String>) -> Self {
        Error(message.into())
    }
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Error {}
