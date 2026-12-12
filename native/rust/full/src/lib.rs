//! Roster Lock room client with bundled I/O. So far this re-exports
//! `roster-lock-core` and holds the conformance adapter; the WebSocket,
//! piece store, plugins and C ABI come next (docs/v2/rust-sdk.md).

pub use roster_lock_core as core;
pub use roster_lock_plugins as plugins;

pub mod filesystem;
#[cfg(feature = "relay-client")]
pub mod relay_client;

/// The download plugins this build includes.
pub fn default_download_plugins() -> roster_lock_core::pieces::DownloadPlugins {
    #[allow(unused_mut)]
    let mut plugins = roster_lock_core::pieces::DownloadPlugins::default();
    #[cfg(feature = "download-protocol-http")]
    plugins.protocols.push(Box::new(
        roster_lock_plugins::download::protocol::http::Http,
    ));
    #[cfg(feature = "download-compression-gzip")]
    plugins.decompressors.push(Box::new(
        roster_lock_plugins::download::compression::gzip::Gzip,
    ));
    #[cfg(feature = "download-archive-tar")]
    plugins
        .archives
        .push(Box::new(roster_lock_plugins::download::archive::tar::Tar));
    #[cfg(feature = "download-archive-zip")]
    plugins
        .archives
        .push(Box::new(roster_lock_plugins::download::archive::zip::Zip));
    plugins
}

/// A fresh random 12-byte AES-GCM IV from the OS.
pub fn random_iv() -> [u8; 12] {
    let mut iv = [0u8; 12];
    getrandom::getrandom(&mut iv).expect("the OS random number generator failed");
    iv
}
