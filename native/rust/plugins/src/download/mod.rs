//! Download plugins: protocols fetch a URL, compressions undo a layer, and
//! archives unpack the result into a piece folder. Full downloads skip that
//! chain and produce the piece's files themselves.

pub mod archive;
pub mod compression;
pub mod full;
pub mod protocol;
