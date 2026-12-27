//! Full downloads: sources that produce a piece's files directly instead of
//! a byte stream for the protocol/compression/archive chain
//! (roster_lock_core::pieces::FullDownload).

#[cfg(feature = "download-full-steam-workshop")]
pub mod steam_workshop;
