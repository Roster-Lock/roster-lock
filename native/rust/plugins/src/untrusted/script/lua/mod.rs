//! Lua selection scripts (feature `untrusted-script-lua`): native Lua 5.4
//! (vendored by mlua) running the shared native/shared/lua/runner/*.lua, which
//! does the sandboxing, gas counting, ordered pairs/next and JSON conversion -
//! so every machine running this gets the same results and gas use.

use mlua::{Lua, LuaOptions, LuaString, StdLib};
use roster_lock_core::script::{canonical_script_path, ConfigParser, RunnerFiles, ScriptGlobals};
use roster_lock_core::selection::ScriptRunner;
use serde_json::Value;
use std::cell::RefCell;

/// The shared runner: its parts joined, in order, into one chunk. Keep the
/// list in sync with RUNNER_PARTS in plugins/untrusted/script/lua/scripts/sync-runner.mjs.
static RUNNER_LUA: &str = concat!(
    include_str!("../../../../../../shared/lua/runner/prelude.lua"),
    include_str!("../../../../../../shared/lua/runner/keys.lua"),
    include_str!("../../../../../../shared/lua/runner/json.lua"),
    include_str!("../../../../../../shared/lua/runner/sandbox.lua"),
);

/// The most memory one script run may use. Far beyond what selection scripts
/// need; it stops a script from exhausting the game's memory.
const MEMORY_LIMIT: usize = 256 * 1024 * 1024;

/// What scripts reach outside the Lua sandbox (the runner's host contract, in prelude.lua).
/// JSON strings go across as-is: the runner decodes them.
pub trait LuaHost {
    /// A number in [0, 1).
    fn random_float(&mut self) -> f64;
    /// An integer in [min, max).
    fn random_int(&mut self, min: i64, max: i64) -> Result<i64, String>;
    /// A JSON array: shuffled start..start+length.
    fn shuffle_indexes(&mut self, length: i64, start: i64) -> Result<String, String>;
    /// A JSON object.
    fn piece_meta(&mut self, piece_type: &str, piece_id: &str) -> String;
    /// A JSON array of ids.
    fn available_pieces(&mut self, piece_type: &str) -> String;
    /// `{"ok":true,"source":{path,type,content|value}}` or `{"ok":false,"error":"..."}`.
    fn require_source(&mut self, path: &str, from_path: &str) -> String;
    fn log(&mut self, message: &str);
}

/// One script run's inputs.
pub struct Script<'a> {
    pub source: &'a str,
    /// The entry function, usually "main".
    pub method: &'a str,
    /// The entry script's dictionary key, for require().
    pub entry_path: &'a str,
    /// The ScriptPurposeInput as JSON.
    pub input_json: &'a str,
}

/// Runs `script` in a fresh Lua state and returns its result, or the error a
/// script (or the runtime) raised.
pub fn run_script(script: &Script, host: &mut dyn LuaHost) -> Result<Value, String> {
    let outcome = run_runner(script, host).map_err(|e| format!("Lua runtime failed: {e}"))?;
    let outcome: Value =
        serde_json::from_str(&outcome).map_err(|e| format!("runner returned bad JSON: {e}"))?;
    if outcome["ok"] == Value::Bool(true) {
        Ok(outcome["value"].clone())
    } else {
        Err(outcome["error"]
            .as_str()
            .unwrap_or("Unknown Error")
            .to_string())
    }
}

fn text(s: LuaString) -> String {
    s.to_string_lossy().to_string()
}

fn run_runner(script: &Script, host: &mut dyn LuaHost) -> mlua::Result<String> {
    // The runner needs `debug` for its gas hook, and removes it before the
    // script runs; mlua counts loading it as unsafe.
    let lua =
        unsafe { Lua::unsafe_new_with(StdLib::ALL_SAFE | StdLib::DEBUG, LuaOptions::default()) };
    lua.set_memory_limit(MEMORY_LIMIT)?;
    let globals = lua.globals();
    globals.set("__rl_script", script.source)?;
    globals.set("__rl_method", script.method)?;
    globals.set("__rl_entry_path", script.entry_path)?;
    globals.set("__rl_input", script.input_json)?;

    let host = RefCell::new(host);
    lua.scope(|scope| {
        globals.set(
            "__rl_random_float",
            scope.create_function(|_, ()| Ok(host.borrow_mut().random_float()))?,
        )?;
        globals.set(
            "__rl_random_int",
            scope.create_function(|_, (min, max): (i64, i64)| {
                host.borrow_mut()
                    .random_int(min, max)
                    .map_err(mlua::Error::runtime)
            })?,
        )?;
        globals.set(
            "__rl_shuffle_indexes",
            scope.create_function(|_, (length, start): (i64, i64)| {
                host.borrow_mut()
                    .shuffle_indexes(length, start)
                    .map_err(mlua::Error::runtime)
            })?,
        )?;
        globals.set(
            "__rl_piece_meta",
            scope.create_function(|_, (piece_type, piece_id): (LuaString, LuaString)| {
                Ok(host
                    .borrow_mut()
                    .piece_meta(&text(piece_type), &text(piece_id)))
            })?,
        )?;
        globals.set(
            "__rl_available_pieces",
            scope.create_function(|_, piece_type: LuaString| {
                Ok(host.borrow_mut().available_pieces(&text(piece_type)))
            })?,
        )?;
        globals.set(
            "__rl_require_source",
            scope.create_function(|_, (path, from): (LuaString, LuaString)| {
                Ok(host.borrow_mut().require_source(&text(path), &text(from)))
            })?,
        )?;
        globals.set(
            "__rl_log",
            scope.create_function(|_, message: LuaString| {
                host.borrow_mut().log(&text(message));
                Ok(())
            })?,
        )?;
        lua.load(RUNNER_LUA)
            .set_name("=runner.lua")
            .eval::<String>()
    })
}

// ---------------------------------------------------------------- lock scripts

/// The runner's file names: `.lua` scripts, `init.lua` for directories.
pub const LUA_FILES: RunnerFiles<'static> = RunnerFiles {
    extensions: &[".lua"],
    directory_files: &["init.lua"],
};

impl LuaHost for ScriptGlobals {
    fn random_float(&mut self) -> f64 {
        ScriptGlobals::random_float(self)
    }
    fn random_int(&mut self, min: i64, max: i64) -> Result<i64, String> {
        ScriptGlobals::random_int(self, min, max).map_err(|e| e.to_string())
    }
    fn shuffle_indexes(&mut self, length: i64, start: i64) -> Result<String, String> {
        ScriptGlobals::shuffle_indexes(self, length, start)
            .map(|indexes| Value::from(indexes).to_string())
            .map_err(|e| e.to_string())
    }
    fn piece_meta(&mut self, piece_type: &str, piece_id: &str) -> String {
        ScriptGlobals::piece_meta(self, piece_type, piece_id).to_string()
    }
    fn available_pieces(&mut self, piece_type: &str) -> String {
        Value::from(ScriptGlobals::available_pieces(self, piece_type)).to_string()
    }
    fn require_source(&mut self, path: &str, from_path: &str) -> String {
        match ScriptGlobals::require_source(self, path, from_path) {
            Ok(source) => serde_json::json!({ "ok": true, "source": source.to_json() }).to_string(),
            Err(error) => {
                serde_json::json!({ "ok": false, "error": error.to_string() }).to_string()
            }
        }
    }
    fn log(&mut self, _message: &str) {}
}

/// Runs the lock's script `entry_src` for `purpose` (a ScriptPurposeInput),
/// the way plugin-runtime's runUntrustedScript does with the Lua runner.
pub fn run_lock_script(
    config: &Value,
    purpose: &Value,
    random_seeds: &[String],
    entry_src: &str,
    method: Option<&str>,
    config_parsers: &[&dyn ConfigParser],
) -> Result<Value, String> {
    let source = config["selection"]["scriptDictionary"][entry_src]["content"]
        .as_str()
        .ok_or_else(|| format!("Missing entry script {entry_src}"))?;
    if !entry_src.ends_with(".lua") {
        return Err(format!("Cannot run script of type {entry_src}"));
    }
    let mut globals = ScriptGlobals::new(config, purpose, random_seeds, &LUA_FILES, config_parsers)
        .map_err(|e| e.to_string())?;
    let entry_path = canonical_script_path(entry_src);
    let script = Script {
        source,
        method: method.unwrap_or("main"),
        entry_path: &entry_path,
        input_json: &purpose.to_string(),
    };
    run_script(&script, &mut globals)
}

/// Runs a lock's Lua scripts for runSelection, with the config formats the
/// game enabled available to `require`.
#[derive(Default)]
pub struct LuaScriptRunner {
    pub config_parsers: Vec<Box<dyn ConfigParser>>,
}

impl ScriptRunner for LuaScriptRunner {
    fn run(
        &mut self,
        config: &Value,
        random_seeds: &[String],
        purpose: &Value,
        entry: &Value,
    ) -> Result<Value, roster_lock_core::Error> {
        let src = entry["src"]
            .as_str()
            .ok_or_else(|| roster_lock_core::Error::new("script ref needs a src"))?;
        let parsers: Vec<&dyn ConfigParser> =
            self.config_parsers.iter().map(|p| p.as_ref()).collect();
        run_lock_script(
            config,
            purpose,
            random_seeds,
            src,
            entry["method"].as_str(),
            &parsers,
        )
        .map_err(roster_lock_core::Error::new)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct TestHost;
    impl LuaHost for TestHost {
        fn random_float(&mut self) -> f64 {
            0.25
        }
        fn random_int(&mut self, min: i64, max: i64) -> Result<i64, String> {
            if min > max {
                Err(format!(
                    "randomInt({min}, {max}): min must not be greater than max"
                ))
            } else {
                Ok(max - 1)
            }
        }
        fn shuffle_indexes(&mut self, length: i64, start: i64) -> Result<String, String> {
            Ok(serde_json::to_string(&(start..start + length).collect::<Vec<_>>()).unwrap())
        }
        fn piece_meta(&mut self, _: &str, id: &str) -> String {
            json!({ "id": id }).to_string()
        }
        fn available_pieces(&mut self, _: &str) -> String {
            "[\"a\",\"b\"]".into()
        }
        fn require_source(&mut self, path: &str, _: &str) -> String {
            if path == "lib.lua" {
                json!({ "ok": true, "source": { "path": "lib.lua", "type": "script", "content": "return { answer = 42 }" } })
                    .to_string()
            } else {
                json!({ "ok": false, "error": format!("Module not found: {path}") }).to_string()
            }
        }
        fn log(&mut self, _: &str) {}
    }

    fn run(source: &str) -> Result<Value, String> {
        let input =
            json!({ "type": "global-validation", "pieceTypes": [], "users": [], "input": {} })
                .to_string();
        run_script(
            &Script {
                source,
                method: "main",
                entry_path: "main.lua",
                input_json: &input,
            },
            &mut TestHost,
        )
    }

    #[test]
    fn runs_a_script() {
        assert_eq!(
            run("function main() return { 1, 'two', { a = true } } end"),
            Ok(json!([1, "two", { "a": true }]))
        );
    }

    #[test]
    fn reports_lua_errors() {
        let error = run("function main() local x = nil return x.y end").unwrap_err();
        assert!(error.contains("attempt to index a nil value"), "{error}");
    }

    #[test]
    fn iterates_pairs_in_order_and_uses_host_functions() {
        let result = run(
            "function main() local t = { c = 1, a = 2, [3] = 3, b = 4 } local o = {} for k in pairs(t) do o[#o+1] = tostring(k) end
            return { o, math.random(5), getPieceMeta('x', 'hero').id, getAvailablePieces('x'), require('lib.lua').answer } end",
        );
        assert_eq!(
            result,
            Ok(json!([["3", "a", "b", "c"], 5, "hero", ["a", "b"], 42]))
        );
    }

    #[test]
    fn enforces_the_gas_limit() {
        assert_eq!(
            run("function main() while true do end end"),
            Err("Script gas limit exceeded".into())
        );
    }

    #[test]
    fn host_errors_become_lua_errors() {
        let error = run("function main() return randomInt(5, 1) end").unwrap_err();
        assert!(
            error.contains("min must not be greater than max"),
            "{error}"
        );
        let error = run("function main() return require('missing.lua') end").unwrap_err();
        assert!(error.contains("Module not found: missing.lua"), "{error}");
    }

    #[test]
    fn limits_memory() {
        // Each string is 10 MB, so the limit is reached within ~25 steps,
        // long before the gas limit.
        let error = run("function main() local t = {} for i = 1, 1000 do t[i] = string.rep('x', 10000000) .. i end end").unwrap_err();
        assert!(error.contains("memory"), "{error}");
    }
}
