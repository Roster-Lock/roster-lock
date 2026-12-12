//! `.gz`

use roster_lock_core::pieces::Decompressor;
use std::io::Read;

pub struct Gzip;

impl Decompressor for Gzip {
    fn name(&self) -> &str {
        "gzip"
    }

    fn extensions(&self) -> &[&str] {
        &[".gz"]
    }

    fn decompress<'a>(&self, input: Box<dyn Read + 'a>) -> Box<dyn Read + 'a> {
        Box::new(flate2::read::GzDecoder::new(input))
    }
}
