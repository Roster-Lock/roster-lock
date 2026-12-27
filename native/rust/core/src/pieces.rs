//! The piece store: makes every piece a final selection names present
//! locally at the version the lock pins (room protocol section 6). All I/O
//! goes through traits - a Filesystem rooted at the store's folder, a PieceIndex
//! and the download plugins - so this module stays free of it.
//!
//! Layout: `<engine>/<pieceType>/<folder>/` per piece, the folder names kept
//! by a PieceIndex (roster-lock's is SQLite) so paths stay short however
//! long the version hashes are. Lookup order: the store, then bundled pieces
//! folders, then each of the piece's download sources in turn.

use crate::piece_version::{self, Classification, PieceFile};
use crate::Error;
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::io::{self, Read};
use std::path::PathBuf;
use std::sync::Mutex;

/// Files a piece folder may hold that aren't part of the piece.
pub const FILES_TO_IGNORE: &[&str] = &["rosterlock.piece-info.json"];

/// The download step a room runs (see room::Job::EnsurePieces).
pub trait PieceStore: Send {
    /// Make every piece in `final_selection` present locally at the version
    /// the lock names, reporting progress (RosterLockDownloadUpdates, without
    /// publicKey) through `report`. Returns the DownloadResultsMap.
    fn ensure_pieces(
        &mut self,
        lock: &Value,
        final_selection: &Value,
        report: &mut dyn FnMut(Value),
    ) -> Result<Value, Error>;
}

// ---------------------------------------------------------------- plugin interfaces

/// Storage rooted at the store's folder. Paths are relative, "/"-separated,
/// and never climb out (the store checks archive paths before writing).
pub trait Filesystem: Send + Sync {
    fn exists(&self, path: &str) -> bool;
    fn create_dir_all(&self, path: &str) -> io::Result<()>;
    /// Succeeds if `path` doesn't exist.
    fn remove_dir_all(&self, path: &str) -> io::Result<()>;
    /// Creates parent folders as needed.
    fn write_file(&self, path: &str, contents: &mut dyn Read) -> io::Result<u64>;
    fn read_file(&self, path: &str) -> io::Result<Vec<u8>>;
    /// Every file under `dir`, recursively, relative to it and "/"-separated.
    fn list_files(&self, dir: &str) -> io::Result<Vec<String>>;
    /// Where the game can open `path` directly, if it's on disk.
    fn native_path(&self, _path: &str) -> Option<PathBuf> {
        None
    }
}

/// A fetched download: the body, the path its processors are chosen by
/// (after redirects), and its size if known.
pub struct Fetched {
    pub body: Box<dyn Read + Send>,
    pub pathname: String,
    pub total_bytes: Option<u64>,
}

/// Fetches a URL (http, ...). Plugin kind `dl-protocol`.
pub trait DownloadProtocol: Send + Sync {
    fn name(&self) -> &str;
    fn handles(&self, url: &str) -> bool;
    fn fetch(&self, url: &str) -> Result<Fetched, Error>;
}

/// Undoes one compression layer (.gz, ...). Plugin kind `dl-compression`.
pub trait Decompressor: Send + Sync {
    fn name(&self) -> &str;
    /// With the dot: ".gz".
    fn extensions(&self) -> &[&str];
    fn decompress<'a>(&self, input: Box<dyn Read + 'a>) -> Box<dyn Read + 'a>;
}

/// Unpacks an archive (.tar, .zip, ...), handing each regular file to
/// `file(path, contents)`. Plugin kind `dl-archive`.
pub trait ArchiveHandler: Send + Sync {
    fn name(&self) -> &str;
    /// With the dot: ".tar".
    fn extensions(&self) -> &[&str];
    fn extract(
        &self,
        input: Box<dyn Read + '_>,
        file: &mut dyn FnMut(&str, &mut dyn Read) -> Result<(), Error>,
    ) -> Result<(), Error>;
}

/// Produces a piece's files itself, for a source that isn't a byte stream
/// to decompress and unpack - e.g. Steam Workshop, which downloads into a
/// folder of its own. Hands each regular file to `file(path, contents)`,
/// like an archive does, so the store still writes, checks paths and
/// verifies the version. Plugin kind `dl-full`.
pub trait FullDownload: Send + Sync {
    fn name(&self) -> &str;
    fn handles(&self, url: &str) -> bool;
    /// `progress` takes the fraction done, 0.0 to 1.0.
    fn fetch(
        &self,
        url: &str,
        progress: &mut dyn FnMut(f64),
        file: &mut dyn FnMut(&str, &mut dyn Read) -> Result<(), Error>,
    ) -> Result<(), Error>;
}

/// The download plugins a game enabled. A source goes to the first `full`
/// plugin that handles it, otherwise to a protocol and then the
/// decompressors and archive its file name calls for.
#[derive(Default)]
pub struct DownloadPlugins {
    pub full: Vec<Box<dyn FullDownload>>,
    pub protocols: Vec<Box<dyn DownloadProtocol>>,
    pub decompressors: Vec<Box<dyn Decompressor>>,
    pub archives: Vec<Box<dyn ArchiveHandler>>,
}

/// The download-failure error when a source's files don't hash to the
/// version the lock pins. Any source that can change after a roster is
/// locked can hit it: Steam Workshop only serves an item's latest version,
/// and an http URL or a git branch can be updated in place.
pub const VERSION_MISMATCH: &str = "Version Mismatch: this source's files don't match the version the roster lock pins - the source may have been updated since the roster was locked";

impl DownloadPlugins {
    /// The decompressors (outermost first) and archive handler for a
    /// download's file name: `piece.tar.gz` is gzip, then tar.
    pub fn processors_for(
        &self,
        pathname: &str,
    ) -> Result<(Vec<&dyn Decompressor>, &dyn ArchiveHandler), Error> {
        let name = pathname.rsplit('/').next().unwrap_or(pathname);
        let mut parts: Vec<&str> = name.split('.').skip(1).collect();
        parts.reverse();
        let mut decompressors: Vec<&dyn Decompressor> = Vec::new();
        while parts.len() > decompressors.len() + 1 {
            let ext = format!(".{}", parts[decompressors.len()]);
            match self
                .decompressors
                .iter()
                .find(|d| d.extensions().contains(&ext.as_str()))
            {
                Some(d) => decompressors.push(d.as_ref()),
                None => break,
            }
        }
        let archive_ext = parts.get(decompressors.len()).ok_or_else(|| {
            Error::new(format!(
                "No extension found for archive handler in: {pathname}"
            ))
        })?;
        let ext = format!(".{archive_ext}");
        let archive = self
            .archives
            .iter()
            .find(|a| a.extensions().contains(&ext.as_str()))
            .ok_or_else(|| {
                Error::new(format!(
                    "No archive handler found for extension {ext} in: {pathname}"
                ))
            })?;
        Ok((decompressors, archive.as_ref()))
    }
}

// ---------------------------------------------------------------- assets

fn check_path_variable(value: &str) -> Result<(), Error> {
    let ok = (1..=64).contains(&value.len())
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == ' ');
    if ok {
        Ok(())
    } else {
        Err(Error::new(format!("Invalid path variable value {value:?}")))
    }
}

/// The classification of the first asset whose glob matches `path`
/// (`<variable>`s filled in from the piece's path variables), as
/// core/shared's getMatchingAssetsForFile does. `*` doesn't cross "/".
pub fn classify_file(
    definition: &Value,
    path_variables: &Value,
    path: &str,
) -> Result<Option<Classification>, Error> {
    Ok(matching_asset(definition, path_variables, path)?
        .and_then(|asset| asset["classification"].as_str())
        .and_then(Classification::parse))
}

/// The first asset definition whose glob matches `path` (see classify_file).
pub fn matching_asset<'a>(
    definition: &'a Value,
    path_variables: &Value,
    path: &str,
) -> Result<Option<&'a Value>, Error> {
    let variables = path_variables.as_object().cloned().unwrap_or_default();
    for value in variables.values() {
        check_path_variable(value.as_str().unwrap_or_default())?;
    }
    for asset in definition["assets"].as_array().into_iter().flatten() {
        for glob in asset["glob"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            let mut glob = glob.to_string();
            for (name, value) in &variables {
                glob = glob.replace(&format!("<{name}>"), value.as_str().unwrap_or_default());
            }
            let matched = path == glob
                || globset::GlobBuilder::new(&glob)
                    .literal_separator(true)
                    .build()
                    .map(|g| g.compile_matcher().is_match(path))
                    .unwrap_or(false);
            if matched {
                return Ok(Some(asset));
            }
        }
    }
    Ok(None)
}

/// The version of the piece whose files are in `dir`.
fn folder_version(
    fs: &dyn Filesystem,
    dir: &str,
    definition: &Value,
    path_variables: &Value,
) -> Result<piece_version::PieceVersion, Error> {
    let io = |e: io::Error| Error::new(format!("{dir}: {e}"));
    let mut paths = fs.list_files(dir).map_err(io)?;
    paths.retain(|p| !FILES_TO_IGNORE.contains(&p.as_str()));
    let mut files = Vec::new();
    for path in paths {
        let classification = classify_file(definition, path_variables, &path)?
            .ok_or_else(|| Error::new(format!("No asset found for {path}")))?;
        let content = fs.read_file(&format!("{dir}/{path}")).map_err(io)?;
        files.push((path, classification, content));
    }
    let files: Vec<PieceFile> = files
        .iter()
        .map(|(path, classification, content)| PieceFile {
            path,
            classification: *classification,
            content,
        })
        .collect();
    Ok(piece_version::calculate(&files))
}

/// A path from an archive, made safe to write under a piece folder: "/"
/// separators, no leading "./", and never absolute or climbing out.
pub fn safe_archive_path(path: &str) -> Result<Option<String>, Error> {
    let normalized = path.replace('\\', "/");
    if normalized.starts_with('/') || normalized.chars().nth(1) == Some(':') {
        return Err(Error::new(format!("Archive path {path:?} is absolute")));
    }
    let mut parts = Vec::new();
    for part in normalized.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                return Err(Error::new(format!(
                    "Archive path {path:?} climbs out of the piece folder"
                )))
            }
            other => parts.push(other),
        }
    }
    Ok(if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    })
}

// ---------------------------------------------------------------- the store

fn safe_segment(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() || cleaned.chars().all(|c| c == '.') {
        "_".into()
    } else {
        cleaned
    }
}

/// A Read that reports how much has passed through it.
struct Counting<'a> {
    inner: Box<dyn Read + Send>,
    read: u64,
    on_read: &'a mut dyn FnMut(u64),
}

impl Read for Counting<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.read += n as u64;
        (self.on_read)(self.read);
        Ok(n)
    }
}

// ---------------------------------------------------------------- the index

/// Which piece a pieces folder entry is: the full version hashes, never
/// shortened.
#[derive(Debug, Clone, Copy)]
pub struct PieceKey<'a> {
    pub engine: &'a str,
    pub piece_type: &'a str,
    pub logic: &'a str,
    pub media: &'a str,
}

/// What `PieceIndex::claim` found.
#[derive(Debug, PartialEq)]
pub enum Claim {
    /// The piece is complete in this folder.
    Complete(String),
    /// This index now owns the piece's download, into this fresh folder.
    /// `abandoned` is a folder a crashed claimant left half-written.
    Claimed {
        folder: String,
        abandoned: Option<String>,
    },
}

/// The record of a pieces folder: which pieces it holds and in which
/// folders, and which are mid-download. Folder names are single path
/// segments; the store puts them under `<engine>/<pieceType>/`.
///
/// One index instance is one claimant. Several processes (several running
/// copies of a game) can share a pieces folder when their indexes coordinate
/// through it, as roster-lock's SQLite index does.
pub trait PieceIndex: Send + Sync {
    /// The folder of the complete piece, if there is one.
    fn lookup(&self, key: &PieceKey) -> Result<Option<String>, Error>;
    /// Complete, or claimed for this index to download. Blocks while another
    /// live claimant is downloading the piece. While this index holds a
    /// claim it keeps it alive on its own, however long the download takes.
    fn claim(&self, key: &PieceKey) -> Result<Claim, Error>;
    /// Marks a claimed piece complete. Fails if the claim was lost (taken
    /// over as stale), in which case the download must not be used.
    fn complete(&self, key: &PieceKey, source: &str) -> Result<(), Error>;
    /// Gives up a claim: every source failed.
    fn release(&self, key: &PieceKey);
    /// Forgets a complete piece whose folder is gone.
    fn forget(&self, key: &PieceKey, folder: &str);
}

/// A read-only pieces folder - e.g. pieces shipped with the game. It's a
/// copy of a store's folder: its files and its index.
pub struct BundledPieces {
    pub fs: Box<dyn Filesystem>,
    pub index: Box<dyn PieceIndex>,
}

// ---------------------------------------------------------------- the store

/// Pieces in a folder: `<engine>/<pieceType>/<folder>/` per piece, with a
/// PieceIndex recording which folder is which. Lookup order: the store,
/// then bundled folders, then each of the piece's download sources in turn.
/// A download is written into a folder only this claimant uses and is
/// marked complete once its version checks out, so a complete folder is
/// never rewritten while a game might be reading it.
pub struct LocalPieceStore {
    pub fs: Box<dyn Filesystem>,
    pub index: Box<dyn PieceIndex>,
    pub downloads: DownloadPlugins,
    pub bundled: Vec<BundledPieces>,
    verified_bundled: Mutex<HashSet<(usize, String)>>,
}

struct Located {
    /// The piece's folder inside the store's folder or a bundled one.
    dir: String,
    origin: &'static str,
    /// Which bundled folder, if it's from one.
    bundled: Option<usize>,
}

impl LocalPieceStore {
    pub fn new(
        fs: Box<dyn Filesystem>,
        index: Box<dyn PieceIndex>,
        downloads: DownloadPlugins,
        bundled: Vec<BundledPieces>,
    ) -> Self {
        LocalPieceStore {
            fs,
            index,
            downloads,
            bundled,
            verified_bundled: Mutex::new(HashSet::new()),
        }
    }

    /// Where a piece's folder lives, relative to a pieces folder.
    pub fn piece_dir(key: &PieceKey, folder: &str) -> String {
        format!(
            "{}/{}/{}",
            safe_segment(key.engine),
            safe_segment(key.piece_type),
            safe_segment(folder)
        )
    }

    fn piece_key<'a>(lock: &'a Value, piece_type: &'a str, piece: &'a Value) -> PieceKey<'a> {
        PieceKey {
            engine: lock["engine"]["name"].as_str().unwrap_or("engine"),
            piece_type,
            logic: piece["version"]["logic"].as_str().unwrap_or_default(),
            media: piece["version"]["media"].as_str().unwrap_or_default(),
        }
    }

    /// The store's complete folder for a piece, unless it's been deleted
    /// (then the index forgets it).
    fn indexed_at(&self, key: &PieceKey, folder: String) -> Option<Located> {
        let dir = Self::piece_dir(key, &folder);
        if self.fs.exists(&dir) {
            Some(Located {
                dir,
                origin: "indexed",
                bundled: None,
            })
        } else {
            self.index.forget(key, &folder);
            None
        }
    }

    /// The piece if it's already here - in the store or a bundled folder
    /// (verified against the lock once per run) - without downloading.
    fn find_present(
        &self,
        lock: &Value,
        piece_type: &str,
        piece: &Value,
    ) -> Result<Option<Located>, Error> {
        let definition = &lock["engine"]["pieceDefinitions"][piece_type];
        let key = Self::piece_key(lock, piece_type, piece);
        if let Some(found) = self
            .index
            .lookup(&key)?
            .and_then(|folder| self.indexed_at(&key, folder))
        {
            return Ok(Some(found));
        }
        for (number, bundled) in self.bundled.iter().enumerate() {
            let Some(folder) = bundled.index.lookup(&key).ok().flatten() else {
                continue;
            };
            let dir = Self::piece_dir(&key, &folder);
            if !bundled.fs.exists(&dir) {
                continue;
            }
            let verified = (number, dir.clone());
            let known = self
                .verified_bundled
                .lock()
                .map(|v| v.contains(&verified))
                .unwrap_or(false);
            let good = known
                || folder_version(
                    bundled.fs.as_ref(),
                    &dir,
                    definition,
                    &piece["pathVariables"],
                )
                .is_ok_and(|v| v.logic == key.logic && v.media == key.media);
            if good {
                if let Ok(mut set) = self.verified_bundled.lock() {
                    set.insert(verified);
                }
                return Ok(Some(Located {
                    dir,
                    origin: "bundled",
                    bundled: Some(number),
                }));
            }
        }
        Ok(None)
    }

    /// The filesystem a located piece is on.
    fn fs_of(&self, located: &Located) -> &dyn Filesystem {
        match located.bundled {
            Some(number) => self.bundled[number].fs.as_ref(),
            None => self.fs.as_ref(),
        }
    }

    /// A located piece's folder as the game should open it: a native path
    /// when the filesystem has one.
    fn folder_path(&self, located: &Located) -> String {
        self.fs_of(located)
            .native_path(&located.dir)
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| located.dir.clone())
    }

    fn roster_piece<'a>(
        lock: &'a Value,
        piece_type: &str,
        piece_id: &str,
    ) -> Result<&'a Value, Error> {
        lock["rosters"][piece_type]
            .as_array()
            .and_then(|roster| roster.iter().find(|p| p["id"].as_str() == Some(piece_id)))
            .ok_or_else(|| {
                Error::new(format!(
                    "Missing Piece {piece_id} for piece type {piece_type}"
                ))
            })
    }

    fn download_result(
        &self,
        piece_type: &str,
        piece_id: &str,
        piece: &Value,
        located: &Located,
    ) -> Value {
        json!({
            "pieceType": piece_type,
            "pieceId": piece_id,
            "pieceVersions": { "logic": piece["version"]["logic"], "media": piece["version"]["media"] },
            "folder": self.folder_path(located),
            "origin": located.origin,
        })
    }

    /// Whether a piece of the lock is already present, without downloading
    /// it: its DownloadResult (origin "indexed" or "bundled"), or None.
    pub fn locate(
        &self,
        lock: &Value,
        piece_type: &str,
        piece_id: &str,
    ) -> Result<Option<Value>, Error> {
        let piece = Self::roster_piece(lock, piece_type, piece_id)?;
        Ok(self
            .find_present(lock, piece_type, piece)?
            .map(|located| self.download_result(piece_type, piece_id, piece, &located)))
    }

    /// The files of a present piece that belong to the asset `asset_name`
    /// (the first asset whose glob matches each file, as for versions):
    /// paths relative to the piece's folder, sorted. None if the piece isn't
    /// present. Like the match-agent's /v1/piece/asset-files.
    pub fn asset_files(
        &self,
        lock: &Value,
        piece_type: &str,
        piece_id: &str,
        asset_name: &str,
    ) -> Result<Option<Vec<String>>, Error> {
        let piece = Self::roster_piece(lock, piece_type, piece_id)?;
        let definition = &lock["engine"]["pieceDefinitions"][piece_type];
        if !definition["assets"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|asset| asset["name"] == asset_name)
        {
            return Err(Error::new(format!(
                "piece type {piece_type} has no asset {asset_name}"
            )));
        }
        let Some(located) = self.find_present(lock, piece_type, piece)? else {
            return Ok(None);
        };
        let mut files = Vec::new();
        for path in self
            .fs_of(&located)
            .list_files(&located.dir)
            .map_err(|e| Error::new(e.to_string()))?
        {
            if FILES_TO_IGNORE.contains(&path.as_str()) {
                continue;
            }
            let asset = matching_asset(definition, &piece["pathVariables"], &path)?;
            if asset.is_some_and(|asset| asset["name"] == asset_name) {
                files.push(path);
            }
        }
        files.sort();
        Ok(Some(files))
    }

    fn ensure_piece(
        &self,
        lock: &Value,
        piece_type: &str,
        piece: &Value,
        report: &mut dyn FnMut(Value),
    ) -> Result<Located, Error> {
        if let Some(found) = self.find_present(lock, piece_type, piece)? {
            return Ok(found);
        }
        let definition = &lock["engine"]["pieceDefinitions"][piece_type];
        let key = Self::piece_key(lock, piece_type, piece);
        let versions = json!({ "logic": key.logic, "media": key.media });
        let indexed = |folder: String| self.indexed_at(&key, folder);

        // Claim the download. Another process may finish it while we wait;
        // a complete folder that's since vanished is forgotten and claimed
        // again (once - twice would mean something keeps deleting it).
        let mut claim = self.index.claim(&key)?;
        if let Claim::Complete(folder) = claim {
            if let Some(found) = indexed(folder) {
                return Ok(found);
            }
            claim = self.index.claim(&key)?;
        }
        let (folder, abandoned) = match claim {
            Claim::Claimed { folder, abandoned } => (folder, abandoned),
            Claim::Complete(folder) => {
                return indexed(folder)
                    .ok_or_else(|| Error::new("the piece's folder keeps disappearing"))
            }
        };
        if let Some(abandoned) = abandoned {
            let _ = self.fs.remove_dir_all(&Self::piece_dir(&key, &abandoned));
        }
        let dir = Self::piece_dir(&key, &folder);

        for source in piece["downloadSources"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            let attempt = (|| -> Result<(), Error> {
                let io = |e: io::Error| Error::new(e.to_string());
                self.fs.remove_dir_all(&dir).map_err(io)?;
                self.fs.create_dir_all(&dir).map_err(io)?;
                let mut write = |path: &str, contents: &mut dyn Read| -> Result<(), Error> {
                    if let Some(safe) = safe_archive_path(path)? {
                        self.fs
                            .write_file(&format!("{dir}/{safe}"), contents)
                            .map_err(|e| Error::new(e.to_string()))?;
                    }
                    Ok(())
                };
                let mut on_progress = |progress: f64| {
                    report(
                        json!({ "type": "download-progress", "pieceType": piece_type, "pieceVersions": versions, "progress": progress.clamp(0.0, 1.0) }),
                    );
                };
                if let Some(full) = self.downloads.full.iter().find(|p| p.handles(source)) {
                    full.fetch(source, &mut on_progress, &mut write)?;
                } else {
                    let protocol = self
                        .downloads
                        .protocols
                        .iter()
                        .find(|p| p.handles(source))
                        .ok_or_else(|| Error::new("No protocol to handle url"))?;
                    let fetched = protocol.fetch(source)?;
                    let (decompressors, archive) =
                        self.downloads.processors_for(&fetched.pathname)?;
                    let total = fetched.total_bytes;
                    let mut on_read = |read: u64| {
                        on_progress(
                            total
                                .filter(|t| *t > 0)
                                .map(|t| read as f64 / t as f64)
                                .unwrap_or(0.0),
                        );
                    };
                    let mut stream: Box<dyn Read + '_> = Box::new(Counting {
                        inner: fetched.body,
                        read: 0,
                        on_read: &mut on_read,
                    });
                    for decompressor in decompressors {
                        stream = decompressor.decompress(stream);
                    }
                    archive.extract(stream, &mut write)?;
                }
                report(
                    json!({ "type": "download-validation", "pieceType": piece_type, "pieceVersions": versions }),
                );
                let got =
                    folder_version(self.fs.as_ref(), &dir, definition, &piece["pathVariables"])?;
                if got.logic != key.logic || got.media != key.media {
                    return Err(Error::new(VERSION_MISMATCH));
                }
                self.index.complete(&key, source)
            })();
            match attempt {
                Ok(()) => {
                    return Ok(Located {
                        dir,
                        origin: "downloaded",
                        bundled: None,
                    })
                }
                Err(error) => {
                    report(
                        json!({ "type": "download-failure", "pieceType": piece_type, "pieceVersions": versions, "error": error.to_string() }),
                    );
                }
            }
        }
        let _ = self.fs.remove_dir_all(&dir);
        self.index.release(&key);
        Err(Error::new(format!(
            "Failed To Download {piece_type} {}",
            piece["id"].as_str().unwrap_or_default()
        )))
    }
}

/// Every (pieceType, pieceId) a final selection needs: the selected pieces
/// and, recursively, their mandatory and selectable required pieces.
fn needed_pieces(final_selection: &Value) -> Vec<(String, String)> {
    fn walk(
        piece_type: &str,
        piece: &Value,
        seen: &mut HashSet<(String, String)>,
        out: &mut Vec<(String, String)>,
    ) {
        let key = (
            piece_type.to_string(),
            piece["id"].as_str().unwrap_or_default().to_string(),
        );
        if seen.insert(key.clone()) {
            out.push(key);
        }
        for (required_type, entry) in piece["required"].as_object().into_iter().flatten() {
            for list in ["mandatory", "selectable"] {
                for nested in entry[list].as_array().into_iter().flatten() {
                    walk(required_type, nested, seen, out);
                }
            }
        }
    }
    let (mut seen, mut out) = (HashSet::new(), Vec::new());
    for (piece_type, selection) in final_selection.as_object().into_iter().flatten() {
        let lists: Vec<&Value> = match selection["type"].as_str() {
            Some("shared") => vec![&selection["value"]],
            _ => selection["value"]
                .as_object()
                .map(|m| m.values().collect())
                .unwrap_or_default(),
        };
        for piece in lists.into_iter().filter_map(Value::as_array).flatten() {
            walk(piece_type, piece, &mut seen, &mut out);
        }
    }
    out
}

impl PieceStore for LocalPieceStore {
    fn ensure_pieces(
        &mut self,
        lock: &Value,
        final_selection: &Value,
        report: &mut dyn FnMut(Value),
    ) -> Result<Value, Error> {
        let mut results: Map<String, Value> = Map::new();
        for (piece_type, piece_id) in needed_pieces(final_selection) {
            let piece = Self::roster_piece(lock, &piece_type, &piece_id)?;
            let versions =
                json!({ "logic": piece["version"]["logic"], "media": piece["version"]["media"] });
            report(
                json!({ "type": "download-start", "pieceType": piece_type, "pieceVersions": versions }),
            );
            let located = self.ensure_piece(lock, &piece_type, piece, report)?;
            report(
                json!({ "type": "download-finished", "pieceType": piece_type, "pieceVersions": versions }),
            );
            let result = self.download_result(&piece_type, &piece_id, piece, &located);
            let entries = results
                .entry(piece_type.clone())
                .or_insert_with(|| json!({}));
            entries[&piece_id] = result;
        }
        Ok(Value::Object(results))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn makes_archive_paths_safe() {
        assert_eq!(
            safe_archive_path("./a/b.txt").unwrap(),
            Some("a/b.txt".into())
        );
        assert_eq!(
            safe_archive_path("a\\b.txt").unwrap(),
            Some("a/b.txt".into())
        );
        assert_eq!(safe_archive_path("dir/").unwrap(), Some("dir".into()));
        assert_eq!(safe_archive_path("./").unwrap(), None);
        for bad in ["../x", "a/../../x", "/etc/passwd", "C:/x", "a/../b"] {
            assert!(safe_archive_path(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn classifies_by_the_first_matching_glob() {
        let definition = json!({ "assets": [
            { "name": "data", "classification": "logic", "glob": ["<char>/*.json"] },
            { "name": "art", "classification": "media", "glob": ["**/*.png"] },
        ] });
        let vars = json!({ "char": "hero" });
        assert_eq!(
            classify_file(&definition, &vars, "hero/stats.json").unwrap(),
            Some(Classification::Logic)
        );
        assert_eq!(
            classify_file(&definition, &vars, "hero/a/b.png").unwrap(),
            Some(Classification::Media)
        );
        assert_eq!(
            classify_file(&definition, &vars, "hero/deep/stats.json").unwrap(),
            None
        );
        assert!(classify_file(&definition, &json!({ "char": "../x" }), "x").is_err());
    }

    struct Named(&'static str, &'static [&'static str]);
    impl Decompressor for Named {
        fn name(&self) -> &str {
            self.0
        }
        fn extensions(&self) -> &[&str] {
            self.1
        }
        fn decompress<'a>(&self, input: Box<dyn Read + 'a>) -> Box<dyn Read + 'a> {
            input
        }
    }
    impl ArchiveHandler for Named {
        fn name(&self) -> &str {
            self.0
        }
        fn extensions(&self) -> &[&str] {
            self.1
        }
        fn extract(
            &self,
            _: Box<dyn Read + '_>,
            _: &mut dyn FnMut(&str, &mut dyn Read) -> Result<(), Error>,
        ) -> Result<(), Error> {
            Ok(())
        }
    }

    #[test]
    fn picks_processors_from_the_file_name() {
        let plugins = DownloadPlugins {
            full: vec![],
            protocols: vec![],
            decompressors: vec![Box::new(Named("gzip", &[".gz"]))],
            archives: vec![
                Box::new(Named("tar", &[".tar"])),
                Box::new(Named("zip", &[".zip"])),
            ],
        };
        let (d, a) = plugins.processors_for("/files/hero.tar.gz").unwrap();
        assert_eq!(
            (d.iter().map(|d| d.name()).collect::<Vec<_>>(), a.name()),
            (vec!["gzip"], "tar")
        );
        let (d, a) = plugins.processors_for("hero.zip").unwrap();
        assert_eq!((d.len(), a.name()), (0, "zip"));
        assert!(plugins.processors_for("hero.rar").is_err());
        assert!(plugins.processors_for("hero").is_err());
    }

    #[test]
    fn walks_required_pieces_once() {
        let sword = json!({ "id": "sword", "required": {} });
        let final_selection = json!({
            "character": { "type": "personal", "value": {
                "a:0": [{ "id": "hero", "required": { "weapon": { "mandatory": [sword], "selectable": [] } } }],
                "b:0": [{ "id": "hero", "required": { "weapon": { "mandatory": [sword], "selectable": [] } } }],
            } },
            "stage": { "type": "shared", "value": [{ "id": "beach", "required": {} }] },
        });
        assert_eq!(
            needed_pieces(&final_selection),
            vec![
                ("character".into(), "hero".into()),
                ("weapon".into(), "sword".into()),
                ("stage".into(), "beach".into()),
            ]
        );
    }
}
