//! Roster Lock plugins for the native client, laid out like the TypeScript
//! `plugins/` tree. Each one is a cargo feature named after its path, so a
//! game compiles in only the plugins it needs:
//!
//! | Feature | Module |
//! |---|---|
//! | `untrusted-script-lua` | [`untrusted::script::lua`] - Lua selection scripts |
//! | `untrusted-config-json` | [`untrusted::config::json`] - `.json` configs scripts can `require` |
//!
//! Download protocols, compressions and archives (`download::*`) come next.

pub mod untrusted;
