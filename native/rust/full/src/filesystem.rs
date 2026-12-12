//! A piece store folder on disk.

use roster_lock_core::pieces::Filesystem;
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};

pub struct StdFilesystem {
    root: PathBuf,
}

impl StdFilesystem {
    /// Creates `root` if it doesn't exist.
    pub fn new(root: impl Into<PathBuf>) -> io::Result<Self> {
        let root = root.into();
        fs::create_dir_all(&root)?;
        Ok(StdFilesystem { root })
    }

    /// `path` under the root. The store only passes paths it built or
    /// checked, but refuse anything that could climb out anyway.
    fn resolve(&self, path: &str) -> io::Result<PathBuf> {
        if path.split('/').any(|part| part == "..") || path.starts_with('/') {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("path {path:?} leaves the store"),
            ));
        }
        Ok(self.root.join(path))
    }
}

fn walk(base: &Path, dir: &Path, out: &mut Vec<String>) -> io::Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        if entry.file_type()?.is_dir() {
            walk(base, &path, out)?;
        } else if entry.file_type()?.is_file() {
            let relative = path.strip_prefix(base).expect("under base");
            out.push(
                relative
                    .components()
                    .map(|c| c.as_os_str().to_string_lossy())
                    .collect::<Vec<_>>()
                    .join("/"),
            );
        }
    }
    Ok(())
}

impl Filesystem for StdFilesystem {
    fn exists(&self, path: &str) -> bool {
        self.resolve(path).is_ok_and(|p| p.exists())
    }

    fn create_dir_all(&self, path: &str) -> io::Result<()> {
        fs::create_dir_all(self.resolve(path)?)
    }

    fn remove_dir_all(&self, path: &str) -> io::Result<()> {
        match fs::remove_dir_all(self.resolve(path)?) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            other => other,
        }
    }

    fn rename(&self, from: &str, to: &str) -> io::Result<()> {
        fs::rename(self.resolve(from)?, self.resolve(to)?)
    }

    fn write_file(&self, path: &str, contents: &mut dyn Read) -> io::Result<u64> {
        let path = self.resolve(path)?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        io::copy(contents, &mut fs::File::create(path)?)
    }

    fn read_file(&self, path: &str) -> io::Result<Vec<u8>> {
        fs::read(self.resolve(path)?)
    }

    fn list_files(&self, dir: &str) -> io::Result<Vec<String>> {
        let base = self.resolve(dir)?;
        let mut files = Vec::new();
        walk(&base, &base, &mut files)?;
        files.sort();
        Ok(files)
    }

    fn native_path(&self, path: &str) -> Option<PathBuf> {
        self.resolve(path).ok()
    }
}
