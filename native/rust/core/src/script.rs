//! What a selection script can reach outside its runner (room protocol 8.3):
//! the seeded RNG, piece metadata, the available pieces, and require()
//! lookups in the lock's script dictionary. A port of plugin-runtime's
//! getScriptGlobals and require-script.ts; runners (roster-lock-lua) call it.

use crate::prng::{ScriptPurpose, ScriptRng};
use crate::Error;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

/// The file names a script runner handles, e.g. `.lua` and `init.lua`.
pub struct RunnerFiles<'a> {
    pub extensions: &'a [&'a str],
    pub directory_files: &'a [&'a str],
}

/// A config file format scripts can `require` (JSON, JSON5, ...), provided
/// by a plugin - core parses none itself.
pub trait ConfigParser: Send + Sync {
    /// With the dot: ".json".
    fn extensions(&self) -> &[&str];
    fn parse(&self, text: &str) -> Result<Value, String>;
}

/// What `require` found.
#[derive(Debug, Clone, PartialEq)]
pub enum RequiredSource {
    /// A file in the runner's own language - the runner evaluates it.
    Script { path: String, content: String },
    /// A config file, already parsed.
    Config { path: String, value: Value },
}

impl RequiredSource {
    pub fn to_json(&self) -> Value {
        match self {
            RequiredSource::Script { path, content } => {
                serde_json::json!({ "path": path, "type": "script", "content": content })
            }
            RequiredSource::Config { path, value } => {
                serde_json::json!({ "path": path, "type": "config", "value": value })
            }
        }
    }
}

/// Script dictionary keys are paths relative to the lock's script root.
/// Keys with a leading "/" or "./", or backslashes, name the same file.
pub fn canonical_script_path(key: &str) -> String {
    let mut path = key.replace('\\', "/");
    loop {
        if let Some(rest) = path.strip_prefix("./") {
            path = rest.to_string();
        } else if let Some(rest) = path.strip_prefix('/') {
            path = rest.to_string();
        } else {
            return path;
        }
    }
}

/// The text after the last "." in the file name, with the dot (".lua").
fn file_extension(path: &str) -> Option<&str> {
    let name = path.rsplit('/').next().unwrap_or(path);
    name.rfind('.').map(|index| &name[index..])
}

fn import_error(target: &str, from: &str, cause: impl std::fmt::Display) -> Error {
    Error::new(format!(
        "Cannot import \"{target}\" from \"{from}\": {cause}"
    ))
}

/// Resolves `target`, written in the script at `from_path`, inside the
/// dictionary's own root: relative to `from_path`, a leading "/" for the
/// root, ".." never above it. Then tries the runner's extensions and
/// directory files.
pub fn resolve_script_path(
    keys: &HashSet<String>,
    runner: &RunnerFiles,
    from_path: &str,
    target: &str,
) -> Result<String, Error> {
    let normalized = target.replace('\\', "/");
    if normalized.is_empty() {
        return Err(import_error(target, from_path, "Empty path"));
    }
    let mut segments: Vec<String> = if normalized.starts_with('/') {
        Vec::new()
    } else {
        let from = canonical_script_path(from_path);
        let mut parts: Vec<String> = from.split('/').map(str::to_string).collect();
        parts.pop();
        parts
    };
    for segment in normalized.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                if segments.pop().is_none() {
                    return Err(import_error(
                        target,
                        from_path,
                        "Path climbs above the script root",
                    ));
                }
            }
            other => segments.push(other.to_string()),
        }
    }
    let base = segments.join("/");
    let mut candidates = vec![base.clone()];
    candidates.extend(runner.extensions.iter().map(|ext| format!("{base}{ext}")));
    candidates.extend(runner.directory_files.iter().map(|file| {
        if base.is_empty() {
            file.to_string()
        } else {
            format!("{base}/{file}")
        }
    }));
    candidates
        .into_iter()
        .find(|candidate| !candidate.is_empty() && keys.contains(candidate))
        .ok_or_else(|| import_error(target, from_path, "Script Not Found"))
}

/// One script run's globals.
pub struct ScriptGlobals {
    config: Value,
    rng: ScriptRng,
    allowed_piece_types: HashSet<String>,
    scripts: HashMap<String, String>,
    configs: HashMap<String, Result<Value, String>>,
    runner_extensions: Vec<String>,
    runner_directory_files: Vec<String>,
}

fn purpose_of(purpose: &Value) -> Result<ScriptPurpose<'_>, Error> {
    let field = |name: &str| {
        purpose[name]
            .as_str()
            .ok_or_else(|| Error::new(format!("purpose is missing \"{name}\"")))
    };
    match field("type")? {
        "piece-user-validation" => Ok(ScriptPurpose::PieceUserValidation {
            piece_type: field("pieceType")?,
            user_id: field("userId")?,
        }),
        "piece-merge" => Ok(ScriptPurpose::PieceMerge {
            piece_type: field("pieceType")?,
        }),
        "global-validation" => Ok(ScriptPurpose::GlobalValidation),
        other => Err(Error::new(format!("Unknown Purpose {other}"))),
    }
}

impl ScriptGlobals {
    /// `config` is the lock, `purpose` the ScriptPurposeInput, and
    /// `random_seeds` one seed per player.
    pub fn new(
        config: &Value,
        purpose: &Value,
        random_seeds: &[String],
        runner: &RunnerFiles,
        config_parsers: &[&dyn ConfigParser],
    ) -> Result<Self, Error> {
        let rng = ScriptRng::new(&purpose_of(purpose)?, random_seeds);
        let definitions = config["engine"]["pieceDefinitions"]
            .as_object()
            .cloned()
            .unwrap_or_default();

        // A script sees its own piece type and everything it requires; a
        // global validation sees them all.
        let mut allowed = HashSet::new();
        match purpose["pieceType"].as_str() {
            Some(piece_type) => {
                let mut pending = vec![piece_type.to_string()];
                while let Some(next) = pending.pop() {
                    if allowed.insert(next.clone()) {
                        if let Some(requires) = definitions
                            .get(&next)
                            .and_then(|d| d["requires"].as_array())
                        {
                            pending.extend(
                                requires
                                    .iter()
                                    .filter_map(|r| r.as_str().map(str::to_string)),
                            );
                        }
                    }
                }
            }
            None => allowed.extend(definitions.keys().cloned()),
        }

        let dictionary = config["selection"]["scriptDictionary"]
            .as_object()
            .cloned()
            .unwrap_or_default();
        let mut scripts = HashMap::new();
        let mut configs = HashMap::new();
        for (key, entry) in &dictionary {
            let content = entry["content"].as_str().unwrap_or_default().to_string();
            let path = canonical_script_path(key);
            // Config files are parsed up front so require stays synchronous;
            // one that fails to parse only fails the script requiring it.
            if let Some(ext) = file_extension(&path).filter(|ext| !runner.extensions.contains(ext))
            {
                if let Some(parser) = config_parsers
                    .iter()
                    .find(|p| p.extensions().contains(&ext))
                {
                    configs.insert(path.clone(), parser.parse(&content));
                }
            }
            scripts.insert(path, content);
        }

        Ok(ScriptGlobals {
            config: config.clone(),
            rng,
            allowed_piece_types: allowed,
            scripts,
            configs,
            runner_extensions: runner.extensions.iter().map(|s| s.to_string()).collect(),
            runner_directory_files: runner
                .directory_files
                .iter()
                .map(|s| s.to_string())
                .collect(),
        })
    }

    pub fn random_float(&mut self) -> f64 {
        self.rng.next_float()
    }

    pub fn random_int(&mut self, min: i64, max: i64) -> Result<i64, Error> {
        self.rng.next_int(min, max)
    }

    pub fn shuffle_indexes(&mut self, length: i64, start: i64) -> Result<Vec<i64>, Error> {
        self.rng.shuffle_indexes(length, start)
    }

    /// `{ ...defaultMeta, ...values[pieceId] }`, or `{}` for a piece type the
    /// script can't see or that has no meta.
    pub fn piece_meta(&self, piece_type: &str, piece_id: &str) -> Value {
        if !self.allowed_piece_types.contains(piece_type) {
            return Value::Object(Map::new());
        }
        let Some(meta) = self.config["pieceMeta"].get(piece_type) else {
            return Value::Object(Map::new());
        };
        let mut merged = meta["defaultMeta"].as_object().cloned().unwrap_or_default();
        if let Some(specific) = meta["values"].get(piece_id).and_then(Value::as_object) {
            merged.extend(specific.clone());
        }
        Value::Object(merged)
    }

    /// The roster's piece ids, in roster order, or none for a piece type the
    /// script can't see.
    pub fn available_pieces(&self, piece_type: &str) -> Vec<String> {
        if !self.allowed_piece_types.contains(piece_type) {
            return Vec::new();
        }
        self.config["rosters"][piece_type]
            .as_array()
            .map(|pieces| {
                pieces
                    .iter()
                    .filter_map(|p| p["id"].as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn require_source(&self, target: &str, from_path: &str) -> Result<RequiredSource, Error> {
        let keys: HashSet<String> = self.scripts.keys().cloned().collect();
        let extensions: Vec<&str> = self.runner_extensions.iter().map(String::as_str).collect();
        let directory_files: Vec<&str> = self
            .runner_directory_files
            .iter()
            .map(String::as_str)
            .collect();
        let runner = RunnerFiles {
            extensions: &extensions,
            directory_files: &directory_files,
        };
        let path = resolve_script_path(&keys, &runner, from_path, target)?;
        if file_extension(&path).is_some_and(|ext| extensions.contains(&ext)) {
            return Ok(RequiredSource::Script {
                content: self.scripts[&path].clone(),
                path,
            });
        }
        match self.configs.get(&path) {
            Some(Ok(value)) => Ok(RequiredSource::Config {
                path,
                value: value.clone(),
            }),
            Some(Err(cause)) => Err(import_error(target, from_path, cause)),
            None => Err(import_error(
                target,
                from_path,
                format!(
                    "Unsupported extension \"{}\"",
                    file_extension(&path).unwrap_or("")
                ),
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LUA: RunnerFiles = RunnerFiles {
        extensions: &[".lua"],
        directory_files: &["init.lua"],
    };

    fn keys(list: &[&str]) -> HashSet<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn resolves_inside_the_dictionary() {
        let k = keys(&[
            "main.lua",
            "lib/limits.lua",
            "lib/deep/helper.lua",
            "shared/init.lua",
            "data/values.json",
        ]);
        let resolve = |from: &str, target: &str| resolve_script_path(&k, &LUA, from, target);
        assert_eq!(
            resolve("main.lua", "lib/limits.lua").unwrap(),
            "lib/limits.lua"
        );
        assert_eq!(
            resolve("main.lua", "./lib/limits").unwrap(),
            "lib/limits.lua"
        );
        assert_eq!(
            resolve("lib/deep/helper.lua", "../../data/values.json").unwrap(),
            "data/values.json"
        );
        assert_eq!(
            resolve("lib/deep/helper.lua", "/main.lua").unwrap(),
            "main.lua"
        );
        assert_eq!(resolve("main.lua", "shared").unwrap(), "shared/init.lua");
        assert!(resolve("main.lua", "../main.lua")
            .unwrap_err()
            .to_string()
            .contains("climbs above"));
        assert!(resolve("main.lua", "missing.lua")
            .unwrap_err()
            .to_string()
            .contains("Script Not Found"));
    }

    #[test]
    fn canonicalizes_keys() {
        assert_eq!(canonical_script_path("/a/b.lua"), "a/b.lua");
        assert_eq!(canonical_script_path("././a.lua"), "a.lua");
        assert_eq!(canonical_script_path("a\\b.lua"), "a/b.lua");
    }
}
