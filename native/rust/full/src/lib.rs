//! Roster Lock room client with bundled I/O: the filesystem, the SQLite
//! piece index, the download plugins this build includes and the WebSocket
//! room client, over roster-lock-core. The C ABI comes next
//! (docs/v2/rust-sdk.md).

pub use roster_lock_core as core;
pub use roster_lock_plugins as plugins;

pub mod filesystem;
#[cfg(feature = "relay-client")]
pub mod relay_client;
#[cfg(feature = "piece-store-sqlite")]
pub mod sqlite_index;

/// Makes a fresh script runner for each selection job.
pub type ScriptRunners =
    std::sync::Arc<dyn Fn() -> Box<dyn roster_lock_core::selection::ScriptRunner> + Send + Sync>;

/// The script runners this build includes - Lua, and TypeScript/JavaScript
/// with `untrusted-script-ts` - picked by the entry script's extension, with
/// JSON configs.
#[cfg(all(feature = "untrusted-script-lua", feature = "untrusted-config-json"))]
pub fn default_script_runners() -> ScriptRunners {
    std::sync::Arc::new(|| Box::new(default_script_runner()))
}

/// One runner covering every script language this build includes.
#[cfg(all(feature = "untrusted-script-lua", feature = "untrusted-config-json"))]
pub fn default_script_runner() -> roster_lock_plugins::untrusted::script::ByExtension {
    use roster_lock_plugins::untrusted::config::json::JsonConfig;
    use roster_lock_plugins::untrusted::script::{lua, ByExtension};
    let runners = ByExtension::default().with(
        lua::LUA_FILES.extensions,
        lua::LuaScriptRunner {
            config_parsers: vec![Box::new(JsonConfig)],
        },
    );
    #[cfg(feature = "untrusted-script-ts")]
    let runners = runners.with(
        roster_lock_plugins::untrusted::script::ts::TS_FILES.extensions,
        roster_lock_plugins::untrusted::script::ts::TsScriptRunner {
            config_parsers: vec![Box::new(JsonConfig)],
        },
    );
    runners
}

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

/// A piece store in the pieces folder `folder` (created if needed), using
/// the bundled pieces folders read-only, with this build's download plugins.
/// Running games may share one pieces folder; `stale_claim_after` is how
/// long a crashed game's unfinished download holds the others up
/// (sqlite_index::DEFAULT_STALE_AFTER is 30s, and every game sharing the
/// folder should use the same value).
#[cfg(feature = "piece-store-sqlite")]
pub fn open_piece_store(
    folder: &std::path::Path,
    bundled_folders: &[&std::path::Path],
    stale_claim_after: std::time::Duration,
) -> Result<roster_lock_core::pieces::LocalPieceStore, roster_lock_core::Error> {
    use roster_lock_core::pieces::{BundledPieces, LocalPieceStore};
    use roster_lock_core::Error;
    let bundled = bundled_folders
        .iter()
        .map(|folder| {
            Ok(BundledPieces {
                fs: Box::new(
                    filesystem::StdFilesystem::new(folder)
                        .map_err(|e| Error::new(format!("{}: {e}", folder.display())))?,
                ),
                index: Box::new(sqlite_index::SqlitePieceIndex::open_read_only(folder)?),
            })
        })
        .collect::<Result<Vec<_>, Error>>()?;
    let mut index = sqlite_index::SqlitePieceIndex::open(folder)?;
    index.set_stale_after(stale_claim_after);
    let fs = filesystem::StdFilesystem::new(folder)
        .map_err(|e| Error::new(format!("{}: {e}", folder.display())))?;
    Ok(LocalPieceStore::new(
        Box::new(fs),
        Box::new(index),
        default_download_plugins(),
        bundled,
    ))
}

/// open_piece_store from the JSON options games pass:
/// `{"piecesFolder", "bundledFolders"?: [...], "staleClaimSeconds"?}`.
/// `resolve` turns each folder string into a path (an engine wrapper maps
/// its own paths, like Godot's `user://`, here).
#[cfg(feature = "piece-store-sqlite")]
pub fn open_piece_store_from_json(
    options: &serde_json::Value,
    resolve: impl Fn(&str) -> std::path::PathBuf,
) -> Result<roster_lock_core::pieces::LocalPieceStore, roster_lock_core::Error> {
    use roster_lock_core::Error;
    let folder = options["piecesFolder"]
        .as_str()
        .ok_or_else(|| Error::new("the pieces options need piecesFolder"))?;
    let bundled: Vec<std::path::PathBuf> = options["bundledFolders"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(serde_json::Value::as_str)
        .map(&resolve)
        .collect();
    let bundled: Vec<&std::path::Path> = bundled.iter().map(|p| p.as_path()).collect();
    let stale = options["staleClaimSeconds"]
        .as_f64()
        .filter(|s| s.is_finite() && *s > 0.0)
        .map(std::time::Duration::from_secs_f64)
        .unwrap_or(sqlite_index::DEFAULT_STALE_AFTER);
    open_piece_store(&resolve(folder), &bundled, stale)
}

/// A new machine key, from the OS's randomness: the post-quantum hybrid
/// (Ed25519 + ML-DSA-44, `ed25519-mldsa44:<hex>`), roster_lock_core::crypto's
/// DEFAULT_SIGNATURE_ALGORITHM. A machine signs Roster Lock service requests
/// with it - the relay's room routes, a matchmaker's queue, a game
/// coordinator's signaling - via roster_lock_core::crypto::sign. It's there
/// for those services; a game's own cryptography should use a crypto library.
pub fn generate_private_key() -> Result<String, roster_lock_core::Error> {
    generate_private_key_for(roster_lock_core::crypto::DEFAULT_SIGNATURE_ALGORITHM)
}

/// A new machine key of a given algorithm (generate_private_key's, or a plain
/// Ed25519 key for a service that doesn't take the hybrid yet).
pub fn generate_private_key_for(
    algorithm: roster_lock_core::crypto::SignatureAlgorithm,
) -> Result<String, roster_lock_core::Error> {
    let mut random = vec![0u8; algorithm.private_key_length()];
    getrandom::getrandom(&mut random)
        .map_err(|e| roster_lock_core::Error::new(format!("no OS randomness: {e}")))?;
    roster_lock_core::crypto::private_key_from_random(algorithm, &random)
}

/// A fresh random 12-byte AES-GCM IV from the OS.
pub fn random_iv() -> [u8; 12] {
    let mut iv = [0u8; 12];
    getrandom::getrandom(&mut iv).expect("the OS random number generator failed");
    iv
}
