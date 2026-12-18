//! The piece version hash (room protocol 6.1): one SHA-256 per
//! classification over every file's path and content. Must match the
//! TypeScript `calculatePieceVersion` (shared 0.3.0+).

use crate::canonical_json::cmp_utf16;
use sha2::{Digest, Sha256};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Classification {
    Logic,
    Media,
    Doc,
}

impl Classification {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "logic" => Some(Self::Logic),
            "media" => Some(Self::Media),
            "doc" => Some(Self::Doc),
            _ => None,
        }
    }
}

pub struct PieceFile<'a> {
    /// Relative to the piece root, as found on disk or in an archive.
    pub path: &'a str,
    pub classification: Classification,
    pub content: &'a [u8],
}

#[derive(Debug, PartialEq, Eq)]
pub struct PieceVersion {
    pub logic: String,
    pub media: String,
    pub docs: String,
}

/// "./a\\b" and "a/b" are the same file: backslashes become "/" and any
/// leading "./" is dropped.
pub fn normalize_piece_path(path: &str) -> String {
    let mut normalized = path.replace('\\', "/");
    while let Some(rest) = normalized.strip_prefix("./") {
        normalized = rest.to_string();
    }
    normalized
}

pub fn calculate(files: &[PieceFile]) -> PieceVersion {
    let hash_of = |classification: Classification| {
        let mut entries: Vec<(String, [u8; 32])> = files
            .iter()
            .filter(|file| file.classification == classification)
            .map(|file| {
                (
                    normalize_piece_path(file.path),
                    Sha256::digest(file.content).into(),
                )
            })
            .collect();
        // Sorted by path as JS compares strings - UTF-16 code units.
        entries.sort_by(|a, b| cmp_utf16(&a.0, &b.0));
        let mut combined = Sha256::new();
        for (path, sha) in &entries {
            combined.update(path.as_bytes());
            combined.update([0u8]);
            combined.update(sha);
        }
        hex::encode(combined.finalize())
    };
    PieceVersion {
        logic: hash_of(Classification::Logic),
        media: hash_of(Classification::Media),
        docs: hash_of(Classification::Doc),
    }
}
