//! `.zip` - files only. Zip needs random access, so the archive is read into
//! memory first.

use roster_lock_core::pieces::ArchiveHandler;
use roster_lock_core::Error;
use std::io::{Cursor, Read};

pub struct Zip;

impl ArchiveHandler for Zip {
    fn name(&self) -> &str {
        "zip"
    }

    fn extensions(&self) -> &[&str] {
        &[".zip"]
    }

    fn extract(
        &self,
        mut input: Box<dyn Read + '_>,
        file: &mut dyn FnMut(&str, &mut dyn Read) -> Result<(), Error>,
    ) -> Result<(), Error> {
        let mut bytes = Vec::new();
        input
            .read_to_end(&mut bytes)
            .map_err(|e| Error::new(e.to_string()))?;
        let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
            .map_err(|e| Error::new(format!("bad zip: {e}")))?;
        for index in 0..archive.len() {
            let mut entry = archive
                .by_index(index)
                .map_err(|e| Error::new(format!("bad zip entry: {e}")))?;
            if !entry.is_file() {
                continue;
            }
            let path = entry.name().to_string();
            file(&path, &mut entry)?;
        }
        Ok(())
    }
}
