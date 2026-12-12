//! The piece store: makes every piece a final selection names present
//! locally at the version the lock pins (room protocol section 6). All I/O
//! goes through traits - a Filesystem rooted at the store's folder, and the
//! download plugins - so this module stays free of it.
//!
//! Layout: `<engine>/<pieceType>/<logic>-<media>/` holds a piece's files
//! (version prefixes keep paths short); a `<same>.piece.json` record beside
//! it marks it complete. Lookup order: the store, then bundled sources, then
//! each of the piece's download sources in turn. A download lands in a
//! `.partial` folder and is only moved into place once its version checks out.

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
    fn rename(&self, from: &str, to: &str) -> io::Result<()>;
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

/// The download plugins a game enabled.
#[derive(Default)]
pub struct DownloadPlugins {
    pub protocols: Vec<Box<dyn DownloadProtocol>>,
    pub decompressors: Vec<Box<dyn Decompressor>>,
    pub archives: Vec<Box<dyn ArchiveHandler>>,
}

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
                return Ok(asset["classification"]
                    .as_str()
                    .and_then(Classification::parse));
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

pub struct LocalPieceStore {
    pub fs: Box<dyn Filesystem>,
    pub downloads: DownloadPlugins,
    /// Read-only folders with the same layout - e.g. pieces shipped with the
    /// game. A piece found there is used in place once its version checks out.
    pub bundled: Vec<Box<dyn Filesystem>>,
    verified_bundled: Mutex<HashSet<(usize, String)>>,
}

struct Located {
    folder: String,
    origin: &'static str,
}

impl LocalPieceStore {
    pub fn new(
        fs: Box<dyn Filesystem>,
        downloads: DownloadPlugins,
        bundled: Vec<Box<dyn Filesystem>>,
    ) -> Self {
        LocalPieceStore {
            fs,
            downloads,
            bundled,
            verified_bundled: Mutex::new(HashSet::new()),
        }
    }

    fn piece_dir(engine: &str, piece_type: &str, logic: &str, media: &str) -> String {
        let short = |hash: &str| hash.chars().take(24).collect::<String>();
        format!(
            "{}/{}/{}-{}",
            safe_segment(engine),
            safe_segment(piece_type),
            safe_segment(&short(logic)),
            safe_segment(&short(media))
        )
    }

    fn record_matches(fs: &dyn Filesystem, dir: &str, logic: &str, media: &str) -> bool {
        fs.read_file(&format!("{dir}.piece.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .is_some_and(|record| record["logic"] == logic && record["media"] == media)
    }

    fn ensure_piece(
        &self,
        lock: &Value,
        piece_type: &str,
        piece: &Value,
        report: &mut dyn FnMut(Value),
    ) -> Result<Located, Error> {
        let engine = lock["engine"]["name"].as_str().unwrap_or("engine");
        let definition = &lock["engine"]["pieceDefinitions"][piece_type];
        let (logic, media) = (
            piece["version"]["logic"].as_str().unwrap_or_default(),
            piece["version"]["media"].as_str().unwrap_or_default(),
        );
        let versions = json!({ "logic": logic, "media": media });
        let dir = Self::piece_dir(engine, piece_type, logic, media);

        if self.fs.exists(&dir) && Self::record_matches(self.fs.as_ref(), &dir, logic, media) {
            return Ok(Located {
                folder: dir,
                origin: "indexed",
            });
        }

        for (index, bundled) in self.bundled.iter().enumerate() {
            if !bundled.exists(&dir) {
                continue;
            }
            let key = (index, dir.clone());
            let known = self
                .verified_bundled
                .lock()
                .map(|v| v.contains(&key))
                .unwrap_or(false);
            let good = known
                || folder_version(bundled.as_ref(), &dir, definition, &piece["pathVariables"])
                    .is_ok_and(|v| v.logic == logic && v.media == media);
            if good {
                if let Ok(mut verified) = self.verified_bundled.lock() {
                    verified.insert(key);
                }
                let folder = bundled
                    .native_path(&dir)
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or(dir);
                return Ok(Located {
                    folder,
                    origin: "bundled",
                });
            }
        }

        let partial = format!("{dir}.partial");
        for source in piece["downloadSources"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            let attempt = (|| -> Result<(), Error> {
                let io = |e: io::Error| Error::new(e.to_string());
                self.fs.remove_dir_all(&partial).map_err(io)?;
                self.fs.create_dir_all(&partial).map_err(io)?;
                let protocol = self
                    .downloads
                    .protocols
                    .iter()
                    .find(|p| p.handles(source))
                    .ok_or_else(|| Error::new("No protocol to handle url"))?;
                let fetched = protocol.fetch(source)?;
                let (decompressors, archive) = self.downloads.processors_for(&fetched.pathname)?;
                let total = fetched.total_bytes;
                let mut on_read = |read: u64| {
                    let progress = total
                        .filter(|t| *t > 0)
                        .map(|t| (read as f64 / t as f64).min(1.0))
                        .unwrap_or(0.0);
                    report(
                        json!({ "type": "download-progress", "pieceType": piece_type, "pieceVersions": versions, "progress": progress }),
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
                archive.extract(stream, &mut |path, contents| {
                    if let Some(safe) = safe_archive_path(path)? {
                        self.fs
                            .write_file(&format!("{partial}/{safe}"), contents)
                            .map_err(|e| Error::new(e.to_string()))?;
                    }
                    Ok(())
                })?;
                report(
                    json!({ "type": "download-validation", "pieceType": piece_type, "pieceVersions": versions }),
                );
                let got = folder_version(
                    self.fs.as_ref(),
                    &partial,
                    definition,
                    &piece["pathVariables"],
                )?;
                if got.logic != logic || got.media != media {
                    return Err(Error::new("Version Mismatch"));
                }
                self.fs.remove_dir_all(&dir).map_err(io)?;
                self.fs.rename(&partial, &dir).map_err(io)?;
                let record = json!({ "pieceType": piece_type, "pieceId": piece["id"], "logic": logic, "media": media, "source": source });
                self.fs
                    .write_file(
                        &format!("{dir}.piece.json"),
                        &mut record.to_string().as_bytes(),
                    )
                    .map_err(io)?;
                Ok(())
            })();
            match attempt {
                Ok(()) => {
                    return Ok(Located {
                        folder: dir,
                        origin: "downloaded",
                    })
                }
                Err(error) => {
                    let _ = self.fs.remove_dir_all(&partial);
                    report(
                        json!({ "type": "download-failure", "pieceType": piece_type, "pieceVersions": versions, "error": error.to_string() }),
                    );
                }
            }
        }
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
            let piece = lock["rosters"][&piece_type]
                .as_array()
                .and_then(|roster| {
                    roster
                        .iter()
                        .find(|p| p["id"].as_str() == Some(piece_id.as_str()))
                })
                .ok_or_else(|| {
                    Error::new(format!(
                        "Missing Piece {piece_id} for piece type {piece_type}"
                    ))
                })?;
            let versions =
                json!({ "logic": piece["version"]["logic"], "media": piece["version"]["media"] });
            report(
                json!({ "type": "download-start", "pieceType": piece_type, "pieceVersions": versions }),
            );
            let located = self.ensure_piece(lock, &piece_type, piece, report)?;
            report(
                json!({ "type": "download-finished", "pieceType": piece_type, "pieceVersions": versions }),
            );
            let folder = self
                .fs
                .native_path(&located.folder)
                .filter(|_| located.origin != "bundled")
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or(located.folder);
            let entries = results
                .entry(piece_type.clone())
                .or_insert_with(|| json!({}));
            entries[&piece_id] = json!({
                "pieceType": piece_type, "pieceId": piece_id, "pieceVersions": versions, "folder": folder, "origin": located.origin,
            });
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
