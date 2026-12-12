//! The piece store against a real HTTP server with the bundled download
//! plugins: downloading and verifying, indexed reuse, required pieces,
//! falling back across sources, bundled folders, and refusing archives that
//! try to write outside the piece folder.

use roster_lock::core::piece_version::{calculate, Classification, PieceFile};
use roster_lock::core::pieces::{Filesystem, LocalPieceStore, PieceStore};
use roster_lock::default_download_plugins;
use roster_lock::filesystem::StdFilesystem;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};

/// Serves fixed bodies by path on http://localhost:<port>.
struct Server {
    port: u16,
    files: Arc<Mutex<HashMap<String, Vec<u8>>>>,
}

impl Server {
    fn start() -> Server {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let files: Arc<Mutex<HashMap<String, Vec<u8>>>> = Arc::default();
        let served = files.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let mut request = [0u8; 4096];
                let n = stream.read(&mut request).unwrap_or(0);
                let line = String::from_utf8_lossy(&request[..n])
                    .lines()
                    .next()
                    .unwrap_or("")
                    .to_string();
                let path = line.split(' ').nth(1).unwrap_or("/").to_string();
                match served.lock().unwrap().get(&path) {
                    Some(body) => {
                        let _ = write!(
                            stream,
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = stream.write_all(body);
                    }
                    None => {
                        let _ = write!(stream, "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                    }
                }
            }
        });
        Server { port, files }
    }

    fn serve(&self, path: &str, body: Vec<u8>) -> String {
        self.files.lock().unwrap().insert(path.to_string(), body);
        format!("http://localhost:{}{path}", self.port)
    }
}

fn tar_gz(files: &[(&str, &[u8])]) -> Vec<u8> {
    let mut builder = tar::Builder::new(flate2::write::GzEncoder::new(
        Vec::new(),
        flate2::Compression::default(),
    ));
    for (path, content) in files {
        let mut header = tar::Header::new_gnu();
        header.set_size(content.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        builder.append_data(&mut header, path, *content).unwrap();
    }
    builder.into_inner().unwrap().finish().unwrap()
}

/// A tar.gz whose entry name is written raw, bypassing the tar crate's own
/// path checks - how a malicious archive would look.
fn tar_gz_raw_name(name: &str, content: &[u8]) -> Vec<u8> {
    let mut header = [0u8; 512];
    header[..name.len()].copy_from_slice(name.as_bytes());
    header[100..108].copy_from_slice(b"0000644\0");
    header[124..136].copy_from_slice(format!("{:011o}\0", content.len()).as_bytes());
    header[136..148].copy_from_slice(b"00000000000\0");
    header[156] = b'0';
    header[257..263].copy_from_slice(b"ustar\0");
    header[263..265].copy_from_slice(b"00");
    header[148..156].copy_from_slice(b"        ");
    let sum: u32 = header.iter().map(|b| *b as u32).sum();
    header[148..156].copy_from_slice(format!("{sum:06o}\0 ").as_bytes());
    let mut raw = header.to_vec();
    raw.extend_from_slice(content);
    raw.resize(raw.len().div_ceil(512) * 512 + 1024, 0);
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    gz.write_all(&raw).unwrap();
    gz.finish().unwrap()
}

fn zip_of(files: &[(&str, &[u8])]) -> Vec<u8> {
    let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    for (path, content) in files {
        writer
            .start_file(*path, zip::write::SimpleFileOptions::default())
            .unwrap();
        writer.write_all(content).unwrap();
    }
    writer.finish().unwrap().into_inner()
}

/// Files of one piece: data.json is logic, art.png media.
fn piece_files(name: &str) -> Vec<(String, Vec<u8>)> {
    vec![
        (
            "data.json".to_string(),
            format!("{{\"name\":\"{name}\"}}").into_bytes(),
        ),
        ("art.png".to_string(), format!("png of {name}").into_bytes()),
    ]
}

fn version_of(files: &[(String, Vec<u8>)]) -> Value {
    let parts: Vec<PieceFile> = files
        .iter()
        .map(|(path, content)| PieceFile {
            path,
            classification: if path.ends_with(".json") {
                Classification::Logic
            } else {
                Classification::Media
            },
            content,
        })
        .collect();
    let v = calculate(&parts);
    json!({ "logic": v.logic, "media": v.media, "docs": v.docs })
}

fn roster_piece(id: &str, sources: Vec<String>, requires_weapon: Option<&str>) -> Value {
    json!({
        "id": id,
        "version": version_of(&piece_files(id)),
        "humanInfo": { "name": id, "author": "test", "url": "https://example.com" },
        "downloadSources": sources,
        "pathVariables": {},
        "requiredPieces": requires_weapon.map(|w| json!({ "weapon": { "expected": [w], "selectable": false } })).unwrap_or(json!({})),
    })
}

fn lock(heroes: Vec<Value>, weapons: Vec<Value>) -> Value {
    let assets = json!([
        { "name": "data", "classification": "logic", "count": "*", "glob": ["*.json"] },
        { "name": "art", "classification": "media", "count": "*", "glob": ["*.png"] },
    ]);
    json!({
        "engine": { "name": "test-engine", "version": "1", "pieceDefinitions": {
            "character": { "selectionStrategy": "personal", "requires": ["weapon"], "pathVariables": [], "assets": assets },
            "weapon": { "selectionStrategy": "on demand", "requires": [], "pathVariables": [], "assets": assets },
        } },
        "rosters": { "character": heroes, "weapon": weapons },
    })
}

fn final_selection() -> Value {
    json!({ "character": { "type": "personal", "value": {
        "a:0": [{ "id": "hero", "required": { "weapon": { "mandatory": [{ "id": "sword", "required": {} }], "selectable": [] } } }],
    } } })
}

fn archive(id: &str) -> Vec<u8> {
    let files = piece_files(id);
    tar_gz(
        &files
            .iter()
            .map(|(p, c)| (p.as_str(), c.as_slice()))
            .collect::<Vec<_>>(),
    )
}

fn store(dir: &std::path::Path, bundled: Vec<Box<dyn Filesystem>>) -> LocalPieceStore {
    LocalPieceStore::new(
        Box::new(StdFilesystem::new(dir).unwrap()),
        default_download_plugins(),
        bundled,
    )
}

fn ensure(store: &mut LocalPieceStore, lock: &Value) -> (Result<Value, String>, Vec<Value>) {
    let mut events = Vec::new();
    let result = store
        .ensure_pieces(lock, &final_selection(), &mut |e| events.push(e))
        .map_err(|e| e.to_string());
    (result, events)
}

#[test]
fn downloads_verifies_and_reuses_pieces_with_their_required_pieces() {
    let server = Server::start();
    let lock = lock(
        vec![roster_piece(
            "hero",
            vec![server.serve("/hero.tar.gz", archive("hero"))],
            Some("sword"),
        )],
        vec![roster_piece(
            "sword",
            vec![server.serve("/sword.tar.gz", archive("sword"))],
            None,
        )],
    );
    let dir = tempfile::tempdir().unwrap();
    let mut pieces = store(dir.path(), vec![]);

    let (result, events) = ensure(&mut pieces, &lock);
    let result = result.unwrap();
    assert_eq!(result["character"]["hero"]["origin"], "downloaded");
    assert_eq!(result["weapon"]["sword"]["origin"], "downloaded");
    let folder = std::path::PathBuf::from(result["character"]["hero"]["folder"].as_str().unwrap());
    assert_eq!(
        std::fs::read(folder.join("data.json")).unwrap(),
        b"{\"name\":\"hero\"}"
    );
    let kinds: Vec<&str> = events
        .iter()
        .filter(|e| e["pieceType"] == "character")
        .map(|e| e["type"].as_str().unwrap())
        .collect();
    assert_eq!(kinds.first(), Some(&"download-start"));
    assert!(kinds.contains(&"download-progress"));
    assert_eq!(
        &kinds[kinds.len() - 2..],
        &["download-validation", "download-finished"]
    );

    // Already there: nothing fetched, origin indexed.
    server.files.lock().unwrap().clear();
    let (again, _) = ensure(&mut pieces, &lock);
    assert_eq!(again.unwrap()["character"]["hero"]["origin"], "indexed");
}

#[test]
fn falls_back_to_the_next_source_when_one_has_the_wrong_version() {
    let server = Server::start();
    let wrong = server.serve("/wrong.tar.gz", archive("not-hero"));
    let right = server.serve("/hero.tar.gz", archive("hero"));
    let lock = lock(
        vec![roster_piece("hero", vec![wrong, right], Some("sword"))],
        vec![roster_piece(
            "sword",
            vec![server.serve(
                "/sword.zip",
                zip_of(&[
                    ("data.json", b"{\"name\":\"sword\"}"),
                    ("art.png", b"png of sword"),
                ]),
            )],
            None,
        )],
    );
    let dir = tempfile::tempdir().unwrap();
    let (result, events) = ensure(&mut store(dir.path(), vec![]), &lock);
    let result = result.unwrap();
    assert_eq!(result["character"]["hero"]["origin"], "downloaded");
    assert_eq!(
        result["weapon"]["sword"]["origin"], "downloaded",
        "the zip source works too"
    );
    assert!(events
        .iter()
        .any(|e| e["type"] == "download-failure" && e["error"] == "Version Mismatch"));
}

#[test]
fn fails_when_no_source_works() {
    let server = Server::start();
    let lock = lock(
        vec![roster_piece(
            "hero",
            vec![
                server.serve("/missing-on-purpose", vec![]),
                "ftp://nowhere/hero.tar".into(),
            ],
            Some("sword"),
        )],
        vec![],
    );
    server.files.lock().unwrap().clear();
    let dir = tempfile::tempdir().unwrap();
    let (result, events) = ensure(&mut store(dir.path(), vec![]), &lock);
    assert_eq!(result.unwrap_err(), "Failed To Download character hero");
    let failures: Vec<&str> = events
        .iter()
        .filter(|e| e["type"] == "download-failure")
        .map(|e| e["error"].as_str().unwrap())
        .collect();
    assert_eq!(failures.len(), 2);
    assert!(failures[1].contains("No protocol"), "{failures:?}");
}

#[test]
fn refuses_archives_that_write_outside_the_piece_folder() {
    let server = Server::start();
    let evil = server.serve(
        "/evil.tar.gz",
        tar_gz_raw_name("../../escaped.txt", b"gotcha"),
    );
    let lock = lock(
        vec![roster_piece("hero", vec![evil], Some("sword"))],
        vec![],
    );
    let dir = tempfile::tempdir().unwrap();
    let store_dir = dir.path().join("store");
    let (result, events) = ensure(&mut store(&store_dir, vec![]), &lock);
    assert!(result.is_err());
    assert!(events
        .iter()
        .any(|e| e["type"] == "download-failure"
            && e["error"].as_str().unwrap().contains("climbs out")));
    assert!(!dir.path().join("escaped.txt").exists() && !store_dir.join("escaped.txt").exists());
}

#[test]
fn uses_bundled_pieces_in_place_and_ignores_tampered_ones() {
    let server = Server::start();
    let lock = lock(
        vec![roster_piece(
            "hero",
            vec![server.serve("/hero.tar.gz", archive("hero"))],
            Some("sword"),
        )],
        vec![roster_piece(
            "sword",
            vec![server.serve("/sword.tar.gz", archive("sword"))],
            None,
        )],
    );
    // A bundled folder with the store's layout: hero intact, sword tampered with.
    let bundled_dir = tempfile::tempdir().unwrap();
    let bundled = StdFilesystem::new(bundled_dir.path()).unwrap();
    let dir_of = |piece: &Value, piece_type: &str| {
        let short = |h: &Value| h.as_str().unwrap()[..24].to_string();
        format!(
            "test-engine/{piece_type}/{}-{}",
            short(&piece["version"]["logic"]),
            short(&piece["version"]["media"])
        )
    };
    for (path, content) in piece_files("hero") {
        bundled
            .write_file(
                &format!(
                    "{}/{path}",
                    dir_of(&lock["rosters"]["character"][0], "character")
                ),
                &mut content.as_slice(),
            )
            .unwrap();
    }
    bundled
        .write_file(
            &format!(
                "{}/data.json",
                dir_of(&lock["rosters"]["weapon"][0], "weapon")
            ),
            &mut &b"tampered"[..],
        )
        .unwrap();

    let dir = tempfile::tempdir().unwrap();
    let (result, _) = ensure(&mut store(dir.path(), vec![Box::new(bundled)]), &lock);
    let result = result.unwrap();
    assert_eq!(result["character"]["hero"]["origin"], "bundled");
    assert!(result["character"]["hero"]["folder"]
        .as_str()
        .unwrap()
        .starts_with(bundled_dir.path().to_str().unwrap()));
    assert_eq!(result["weapon"]["sword"]["origin"], "downloaded");
}
