//! Roster Lock plugins for the native client, laid out like the TypeScript
//! `plugins/` tree. Each one is a cargo feature named after its path, so a
//! game compiles in only the plugins it needs:
//!
//! | Feature | Module |
//! |---|---|
//! | `untrusted-script-lua` | [`untrusted::script::lua`] - Lua selection scripts |
//! | `untrusted-config-json` | [`untrusted::config::json`] - `.json` configs scripts can `require` |
//! | `download-protocol-http` | [`download::protocol::http`] - `https://` (and `http://localhost`) |
//! | `download-compression-gzip` | [`download::compression::gzip`] - `.gz` |
//! | `download-archive-tar` | [`download::archive::tar`] - `.tar` |
//! | `download-archive-zip` | [`download::archive::zip`] - `.zip` |
//! | `download-full-steam-workshop` | [`download::full::steam_workshop`] - `steam-workshop://<appId>/<itemId>` |

pub mod download;
pub mod untrusted;
