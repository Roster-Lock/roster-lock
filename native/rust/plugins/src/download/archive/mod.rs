//! Archive formats.

#[cfg(feature = "download-archive-tar")]
pub mod tar;
#[cfg(feature = "download-archive-zip")]
pub mod zip;
