//! The pieces folder's index in SQLite (feature `piece-store-sqlite`):
//! `rosterlock.sqlite3.db` beside the piece folders, keyed by the full
//! version hashes, folder names ULIDs - as the TS match-agent's SQLFolderDB.
//!
//! Several processes may share a pieces folder. A download is claimed in an
//! IMMEDIATE transaction, and a thread refreshes the claim's `heartbeat_at`
//! until it's completed or released; other claimants wait for it. A claim
//! whose heartbeat is older than the stale time (DEFAULT_STALE_AFTER, or
//! set_stale_after) belongs to a process that died, and is taken over.

use roster_lock_core::pieces::{Claim, PieceIndex, PieceKey};
use roster_lock_core::Error;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// The index's file name inside a pieces folder.
pub const DB_FILE: &str = "rosterlock.sqlite3.db";
/// A claim not kept alive for this long is a dead process's, unless
/// set_stale_after says otherwise. A claim is refreshed six times per stale
/// time, so a live process is never mistaken for a dead one.
pub const DEFAULT_STALE_AFTER: Duration = Duration::from_secs(30);
/// How often a waiting claimant looks again.
const POLL: Duration = Duration::from_millis(200);

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS pieces (
  engine_name TEXT NOT NULL,
  piece_type TEXT NOT NULL,
  logic_hash TEXT NOT NULL,
  media_hash TEXT NOT NULL,
  folder_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending', 'complete')),
  owner TEXT NOT NULL,
  heartbeat_at INTEGER NOT NULL,
  source TEXT,
  created_at INTEGER NOT NULL,
  completed_at INTEGER,
  PRIMARY KEY (engine_name, piece_type, logic_hash, media_hash)
);
";
const KEY: &str = "engine_name = ?1 AND piece_type = ?2 AND logic_hash = ?3 AND media_hash = ?4";

pub struct SqlitePieceIndex {
    db: Mutex<Connection>,
    /// This claimant: one per index instance.
    owner: String,
    /// The database file, for heartbeat threads' own connections. None when
    /// read-only.
    path: Option<PathBuf>,
    stale_after_ms: i64,
    /// Stop flags of this index's running heartbeats, by key.
    heartbeats: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn sql(error: rusqlite::Error) -> Error {
    Error::new(format!("piece index: {error}"))
}

/// A ULID, lowercase: 48 bits of milliseconds, 80 random bits, Crockford
/// base32. Sorts by creation time and fits any filesystem's name limits.
pub fn ulid() -> Result<String, Error> {
    const ALPHABET: &[u8] = b"0123456789abcdefghjkmnpqrstvwxyz";
    let mut random = [0u8; 10];
    getrandom::getrandom(&mut random).map_err(|e| Error::new(format!("no OS randomness: {e}")))?;
    let mut value: u128 = (now_ms() as u128 & ((1 << 48) - 1)) << 80;
    for byte in random {
        value = value << 8 | byte as u128;
    }
    Ok((0..26)
        .rev()
        .map(|i| ALPHABET[((value >> (i * 5)) & 31) as usize] as char)
        .collect())
}

/// `file:` URI for a path, for SQLite's URI parameters.
fn file_uri(path: &Path) -> String {
    let path = path.to_string_lossy().replace('\\', "/");
    let mut uri = String::from("file:");
    if !path.starts_with('/') {
        uri.push('/'); // Windows: file:/C:/...
    }
    for byte in path.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' | b'/' | b':' => {
                uri.push(byte as char)
            }
            other => uri.push_str(&format!("%{other:02X}")),
        }
    }
    uri
}

impl SqlitePieceIndex {
    /// Opens (creating if needed) the index of the pieces folder `folder`.
    pub fn open(folder: &Path) -> Result<Self, Error> {
        std::fs::create_dir_all(folder)
            .map_err(|e| Error::new(format!("{}: {e}", folder.display())))?;
        let db = Connection::open(folder.join(DB_FILE)).map_err(sql)?;
        db.busy_timeout(Duration::from_secs(30)).map_err(sql)?;
        // The default rollback journal, not WAL: committed rows are always in
        // the .db file itself, so a copied pieces folder is a complete bundled
        // one. Writes are few and small; busy_timeout covers contention.
        db.execute_batch(SCHEMA).map_err(sql)?;
        Self::with(db, Some(folder.join(DB_FILE)))
    }

    /// Opens a bundled pieces folder's index without writing anything - it
    /// may be on read-only media. The folder must not change while open.
    pub fn open_read_only(folder: &Path) -> Result<Self, Error> {
        let file = folder.join(DB_FILE);
        if !file.is_file() {
            return Err(Error::new(format!("{} has no {DB_FILE}", folder.display())));
        }
        let db = Connection::open_with_flags(
            format!("{}?immutable=1", file_uri(&file)),
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI,
        )
        .map_err(sql)?;
        Self::with(db, None)
    }

    fn with(db: Connection, path: Option<PathBuf>) -> Result<Self, Error> {
        Ok(SqlitePieceIndex {
            db: Mutex::new(db),
            owner: ulid()?,
            path,
            stale_after_ms: DEFAULT_STALE_AFTER.as_millis() as i64,
            heartbeats: Mutex::new(HashMap::new()),
        })
    }

    /// How long a claim may go without a heartbeat before another process
    /// takes it over. Every process sharing a folder should use the same
    /// value. At least one second.
    pub fn set_stale_after(&mut self, stale_after: Duration) {
        self.stale_after_ms = stale_after.as_millis().max(1_000) as i64;
    }

    fn start_heartbeat(&self, key: &PieceKey) {
        let Some(path) = self.path.clone() else {
            return;
        };
        let stop = Arc::new(AtomicBool::new(false));
        if let Ok(mut heartbeats) = self.heartbeats.lock() {
            if let Some(old) = heartbeats.insert(key_text(key), stop.clone()) {
                old.store(true, Ordering::SeqCst);
            }
        }
        let (owner, interval) = (self.owner.clone(), self.stale_after_ms / 6);
        let key = [key.engine, key.piece_type, key.logic, key.media].map(str::to_string);
        std::thread::spawn(move || {
            let Ok(db) = Connection::open(&path) else {
                return;
            };
            let _ = db.busy_timeout(Duration::from_millis(interval as u64));
            let mut last = now_ms();
            while !stop.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(50));
                if now_ms() - last < interval {
                    continue;
                }
                last = now_ms();
                let still_ours = db.execute(
                    &format!("UPDATE pieces SET heartbeat_at = ?5 WHERE {KEY} AND owner = ?6 AND status = 'pending'"),
                    params![key[0], key[1], key[2], key[3], last, owner],
                );
                if matches!(still_ours, Ok(0)) {
                    return; // completed, released or taken over
                }
            }
        });
    }

    fn stop_heartbeat(&self, key: &PieceKey) {
        if let Some(stop) = self
            .heartbeats
            .lock()
            .ok()
            .and_then(|mut h| h.remove(&key_text(key)))
        {
            stop.store(true, Ordering::SeqCst);
        }
    }

    fn db(&self) -> Result<std::sync::MutexGuard<'_, Connection>, Error> {
        self.db
            .lock()
            .map_err(|_| Error::new("piece index: poisoned"))
    }

    fn try_claim(&self, key: &PieceKey) -> Result<Option<Claim>, Error> {
        let mut db = self.db()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(sql)?;
        let now = now_ms();
        let row: Option<(String, String, String, i64)> = tx
            .query_row(
                &format!("SELECT status, folder_name, owner, heartbeat_at FROM pieces WHERE {KEY}"),
                params![key.engine, key.piece_type, key.logic, key.media],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()
            .map_err(sql)?;
        let claim = match row {
            Some((status, folder, _, _)) if status == "complete" => Some(Claim::Complete(folder)),
            Some((_, _, owner, heartbeat))
                if owner != self.owner && now - heartbeat < self.stale_after_ms =>
            {
                None
            }
            Some((_, abandoned, _, _)) => {
                let folder = ulid()?;
                tx.execute(
                    &format!("UPDATE pieces SET folder_name = ?5, owner = ?6, heartbeat_at = ?7, created_at = ?7 WHERE {KEY}"),
                    params![key.engine, key.piece_type, key.logic, key.media, folder, self.owner, now],
                )
                .map_err(sql)?;
                Some(Claim::Claimed {
                    folder,
                    abandoned: Some(abandoned),
                })
            }
            None => {
                let folder = ulid()?;
                tx.execute(
                    "INSERT INTO pieces (engine_name, piece_type, logic_hash, media_hash, folder_name, status, owner, heartbeat_at, created_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, 'pending', ?6, ?7, ?7)",
                    params![key.engine, key.piece_type, key.logic, key.media, folder, self.owner, now],
                )
                .map_err(sql)?;
                Some(Claim::Claimed {
                    folder,
                    abandoned: None,
                })
            }
        };
        tx.commit().map_err(sql)?;
        Ok(claim)
    }
}

fn key_text(key: &PieceKey) -> String {
    format!(
        "{}\n{}\n{}\n{}",
        key.engine, key.piece_type, key.logic, key.media
    )
}

impl PieceIndex for SqlitePieceIndex {
    fn lookup(&self, key: &PieceKey) -> Result<Option<String>, Error> {
        self.db()?
            .query_row(
                &format!("SELECT folder_name FROM pieces WHERE {KEY} AND status = 'complete'"),
                params![key.engine, key.piece_type, key.logic, key.media],
                |r| r.get(0),
            )
            .optional()
            .map_err(sql)
    }

    fn claim(&self, key: &PieceKey) -> Result<Claim, Error> {
        loop {
            match self.try_claim(key)? {
                Some(claim @ Claim::Claimed { .. }) => {
                    self.start_heartbeat(key);
                    return Ok(claim);
                }
                Some(claim) => return Ok(claim),
                None => std::thread::sleep(POLL),
            }
        }
    }

    fn complete(&self, key: &PieceKey, source: &str) -> Result<(), Error> {
        self.stop_heartbeat(key);
        let now = now_ms();
        let changed = self
            .db()?
            .execute(
                &format!("UPDATE pieces SET status = 'complete', source = ?5, completed_at = ?6, heartbeat_at = ?6 WHERE {KEY} AND owner = ?7 AND status = 'pending'"),
                params![key.engine, key.piece_type, key.logic, key.media, source, now, self.owner],
            )
            .map_err(sql)?;
        if changed == 1 {
            Ok(())
        } else {
            Err(Error::new("lost the claim on this piece's download"))
        }
    }

    fn release(&self, key: &PieceKey) {
        self.stop_heartbeat(key);
        if let Ok(db) = self.db() {
            let _ = db.execute(
                &format!("DELETE FROM pieces WHERE {KEY} AND owner = ?5 AND status = 'pending'"),
                params![key.engine, key.piece_type, key.logic, key.media, self.owner],
            );
        }
    }

    fn forget(&self, key: &PieceKey, folder: &str) {
        if let Ok(db) = self.db() {
            let _ = db.execute(
                &format!(
                    "DELETE FROM pieces WHERE {KEY} AND folder_name = ?5 AND status = 'complete'"
                ),
                params![key.engine, key.piece_type, key.logic, key.media, folder],
            );
        }
    }
}

impl Drop for SqlitePieceIndex {
    fn drop(&mut self) {
        if let Ok(heartbeats) = self.heartbeats.lock() {
            for stop in heartbeats.values() {
                stop.store(true, Ordering::SeqCst);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: PieceKey = PieceKey {
        engine: "e",
        piece_type: "t",
        logic: "l",
        media: "m",
    };

    #[test]
    fn ulids_are_26_lowercase_chars_and_distinct() {
        let (a, b) = (ulid().unwrap(), ulid().unwrap());
        assert_eq!(a.len(), 26);
        assert!(a
            .chars()
            .all(|c| c.is_ascii_digit() || c.is_ascii_lowercase()));
        assert_ne!(a, b);
    }

    #[test]
    fn claims_completes_and_hands_complete_pieces_to_other_claimants() {
        let dir = tempfile::tempdir().unwrap();
        let (a, b) = (
            SqlitePieceIndex::open(dir.path()).unwrap(),
            SqlitePieceIndex::open(dir.path()).unwrap(),
        );
        let Claim::Claimed {
            folder,
            abandoned: None,
        } = a.claim(&KEY).unwrap()
        else {
            panic!()
        };
        assert_eq!(a.lookup(&KEY).unwrap(), None);
        // b waits on a's live claim, then sees it complete.
        let waiting = std::thread::spawn(move || b.claim(&KEY).unwrap());
        std::thread::sleep(Duration::from_millis(300));
        a.complete(&KEY, "https://x").unwrap();
        assert_eq!(waiting.join().unwrap(), Claim::Complete(folder.clone()));
        assert_eq!(a.lookup(&KEY).unwrap(), Some(folder.clone()));

        // A read-only opening sees the same.
        let bundled = SqlitePieceIndex::open_read_only(dir.path()).unwrap();
        assert_eq!(bundled.lookup(&KEY).unwrap(), Some(folder.clone()));

        a.forget(&KEY, &folder);
        assert_eq!(a.lookup(&KEY).unwrap(), None);
    }

    fn open_with_stale(dir: &Path, ms: u64) -> SqlitePieceIndex {
        let mut index = SqlitePieceIndex::open(dir).unwrap();
        index.stale_after_ms = ms as i64; // below set_stale_after's floor, for speed
        index
    }

    #[test]
    fn takes_over_a_dead_claimants_download() {
        let dir = tempfile::tempdir().unwrap();
        let (dead, alive) = (
            open_with_stale(dir.path(), 300),
            open_with_stale(dir.path(), 300),
        );
        let Claim::Claimed { folder: old, .. } = dead.claim(&KEY).unwrap() else {
            panic!()
        };
        let path = dead.path.clone().unwrap();
        drop(dead); // the process dies without releasing; its heartbeat stops
        let started = std::time::Instant::now();
        let Claim::Claimed { folder, abandoned } = alive.claim(&KEY).unwrap() else {
            panic!()
        };
        assert!(
            started.elapsed() >= Duration::from_millis(150),
            "waited for the stale time"
        );
        assert_eq!(abandoned, Some(old));
        assert_ne!(Some(folder), abandoned);
        // A process that wasn't dead after all can't complete over the new one.
        let mut zombie = SqlitePieceIndex::open(path.parent().unwrap()).unwrap();
        zombie.owner = "zombie".into();
        assert!(zombie.complete(&KEY, "x").is_err());
        alive.complete(&KEY, "x").unwrap();
    }

    #[test]
    fn a_live_claim_outlasts_the_stale_time() {
        let dir = tempfile::tempdir().unwrap();
        let (slow, other) = (
            open_with_stale(dir.path(), 300),
            open_with_stale(dir.path(), 300),
        );
        assert!(matches!(slow.claim(&KEY).unwrap(), Claim::Claimed { .. }));
        std::thread::sleep(Duration::from_millis(1_000));
        assert_eq!(other.try_claim(&KEY).unwrap(), None, "still slow's");
        slow.complete(&KEY, "x").unwrap();
        assert!(matches!(
            other.try_claim(&KEY).unwrap(),
            Some(Claim::Complete(_))
        ));
    }

    #[test]
    fn releasing_lets_the_next_claimant_start_fresh() {
        let dir = tempfile::tempdir().unwrap();
        let (a, b) = (
            SqlitePieceIndex::open(dir.path()).unwrap(),
            SqlitePieceIndex::open(dir.path()).unwrap(),
        );
        a.claim(&KEY).unwrap();
        a.release(&KEY);
        assert!(matches!(
            b.claim(&KEY).unwrap(),
            Claim::Claimed {
                abandoned: None,
                ..
            }
        ));
    }

    #[test]
    fn uris_escape_odd_characters() {
        assert_eq!(
            file_uri(Path::new("/a b/c?#%.db")),
            "file:/a%20b/c%3F%23%25.db"
        );
    }
}
