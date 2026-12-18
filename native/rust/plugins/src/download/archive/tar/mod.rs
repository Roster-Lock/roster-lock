//! `.tar` - regular files only; links and special entries are skipped.

use roster_lock_core::pieces::ArchiveHandler;
use roster_lock_core::Error;
use std::io::Read;

pub struct Tar;

impl ArchiveHandler for Tar {
    fn name(&self) -> &str {
        "tar"
    }

    fn extensions(&self) -> &[&str] {
        &[".tar"]
    }

    fn extract(
        &self,
        input: Box<dyn Read + '_>,
        file: &mut dyn FnMut(&str, &mut dyn Read) -> Result<(), Error>,
    ) -> Result<(), Error> {
        let mut archive = tar::Archive::new(input);
        for entry in archive
            .entries()
            .map_err(|e| Error::new(format!("bad tar: {e}")))?
        {
            let mut entry = entry.map_err(|e| Error::new(format!("bad tar entry: {e}")))?;
            if !entry.header().entry_type().is_file() {
                continue;
            }
            let path = entry
                .path()
                .map_err(|e| Error::new(format!("bad tar path: {e}")))?
                .to_string_lossy()
                .into_owned();
            file(&path, &mut entry)?;
        }
        Ok(())
    }
}
