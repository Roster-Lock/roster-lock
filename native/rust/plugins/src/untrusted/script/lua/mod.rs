//! Lua selection scripts (feature `untrusted-script-lua`): the Lua 5.4
//! WebAssembly build in native/shared/lua (from wasmoon) running the shared
//! runner.lua, which makes results and gas use the same on every machine.
//!
//! glue.wasm is an emscripten build expecting emscripten's JavaScript glue;
//! this crate stands in for it with wasmtime: a frozen clock, failing file
//! and system calls (the sandbox never reaches them), heap growth, and
//! emscripten's setjmp/longjmp, which Lua's error handling relies on.

use anyhow::{anyhow, Result};
use serde_json::Value;
use std::sync::OnceLock;
use wasmtime::{
    AsContext, AsContextMut, Caller, Config, Engine, Func, FuncType, Instance, Linker, Memory,
    Module, Ref, Store, Val, ValType,
};

static GLUE_WASM: &[u8] = include_bytes!("../../../../../../shared/lua/glue.wasm");
static RUNNER_LUA: &str = include_str!("../../../../../../shared/lua/runner.lua");

/// What scripts reach outside the Lua sandbox (runner.lua's host contract).
/// JSON strings go across as-is: the runner decodes them.
pub trait LuaHost: Send {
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

/// Runs `script` and returns its result, or the error a script (or the
/// runtime) raised. A fresh Lua state per run, created with the clock at 0.
pub fn run_script(script: &Script, host: Box<dyn LuaHost>) -> Result<Value, String> {
    let outcome = run_runner(script, host).map_err(|e| format!("Lua runtime failed: {e:#}"))?;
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

/// The runner's file names: `.lua` scripts, `init.lua` for directories.
pub const LUA_FILES: roster_lock_core::script::RunnerFiles<'static> =
    roster_lock_core::script::RunnerFiles {
        extensions: &[".lua"],
        directory_files: &["init.lua"],
    };

impl LuaHost for roster_lock_core::script::ScriptGlobals {
    fn random_float(&mut self) -> f64 {
        roster_lock_core::script::ScriptGlobals::random_float(self)
    }
    fn random_int(&mut self, min: i64, max: i64) -> Result<i64, String> {
        roster_lock_core::script::ScriptGlobals::random_int(self, min, max)
            .map_err(|e| e.to_string())
    }
    fn shuffle_indexes(&mut self, length: i64, start: i64) -> Result<String, String> {
        roster_lock_core::script::ScriptGlobals::shuffle_indexes(self, length, start)
            .map(|indexes| Value::from(indexes).to_string())
            .map_err(|e| e.to_string())
    }
    fn piece_meta(&mut self, piece_type: &str, piece_id: &str) -> String {
        roster_lock_core::script::ScriptGlobals::piece_meta(self, piece_type, piece_id).to_string()
    }
    fn available_pieces(&mut self, piece_type: &str) -> String {
        Value::from(roster_lock_core::script::ScriptGlobals::available_pieces(
            self, piece_type,
        ))
        .to_string()
    }
    fn require_source(&mut self, path: &str, from_path: &str) -> String {
        match roster_lock_core::script::ScriptGlobals::require_source(self, path, from_path) {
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
    config_parsers: &[&dyn roster_lock_core::script::ConfigParser],
) -> Result<Value, String> {
    let source = config["selection"]["scriptDictionary"][entry_src]["content"]
        .as_str()
        .ok_or_else(|| format!("Missing entry script {entry_src}"))?;
    if !entry_src.ends_with(".lua") {
        return Err(format!("Cannot run script of type {entry_src}"));
    }
    let globals = roster_lock_core::script::ScriptGlobals::new(
        config,
        purpose,
        random_seeds,
        &LUA_FILES,
        config_parsers,
    )
    .map_err(|e| e.to_string())?;
    let entry_path = roster_lock_core::script::canonical_script_path(entry_src);
    let script = Script {
        source,
        method: method.unwrap_or("main"),
        entry_path: &entry_path,
        input_json: &purpose.to_string(),
    };
    run_script(&script, Box::new(globals))
}

/// Runs a lock's Lua scripts for runSelection, with the config formats the
/// game enabled available to `require`.
#[derive(Default)]
pub struct LuaScriptRunner {
    pub config_parsers: Vec<Box<dyn roster_lock_core::script::ConfigParser>>,
}

impl roster_lock_core::selection::ScriptRunner for LuaScriptRunner {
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
        let parsers: Vec<&dyn roster_lock_core::script::ConfigParser> =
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

// ---------------------------------------------------------------- wasm setup

struct State {
    host: Box<dyn LuaHost>,
    instance: Option<Instance>,
}

/// emscripten's longjmp, carried as a wasmtime error until the `invoke_*`
/// wrapper that stands for the matching setjmp catches it.
#[derive(Debug)]
struct LongJmp;
impl std::fmt::Display for LongJmp {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("longjmp")
    }
}
impl std::error::Error for LongJmp {}

fn is_longjmp(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| cause.is::<LongJmp>())
}

fn engine_and_module() -> &'static (Engine, Module) {
    static COMPILED: OnceLock<(Engine, Module)> = OnceLock::new();
    COMPILED.get_or_init(|| {
        let engine = Engine::new(&Config::new()).expect("wasmtime engine");
        let module = Module::new(&engine, GLUE_WASM).expect("glue.wasm compiles");
        (engine, module)
    })
}

fn memory(ctx: &mut impl AsContextMut<Data = State>) -> Memory {
    let instance = ctx.as_context().data().instance.expect("instantiated");
    instance
        .get_memory(ctx.as_context_mut(), "memory")
        .expect("memory export")
}

fn call(ctx: &mut impl AsContextMut<Data = State>, name: &str, params: &[Val]) -> Result<Vec<Val>> {
    let instance = ctx.as_context().data().instance.expect("instantiated");
    let func = instance
        .get_func(ctx.as_context_mut(), name)
        .ok_or_else(|| anyhow!("glue.wasm has no export {name}"))?;
    let mut results: Vec<Val> = func
        .ty(ctx.as_context())
        .results()
        .map(|ty| Val::default_for_ty(&ty).unwrap_or(Val::I32(0)))
        .collect();
    func.call(ctx.as_context_mut(), params, &mut results)?;
    Ok(results)
}

fn call_i32(ctx: &mut impl AsContextMut<Data = State>, name: &str, params: &[Val]) -> Result<i32> {
    Ok(call(ctx, name, params)?[0].unwrap_i32())
}

/// Copies `bytes` into a fresh allocation (NUL-terminated), returning its address.
fn alloc_bytes(ctx: &mut impl AsContextMut<Data = State>, bytes: &[u8]) -> Result<i32> {
    let ptr = call_i32(ctx, "malloc", &[Val::I32(bytes.len() as i32 + 1)])?;
    if ptr == 0 {
        return Err(anyhow!("out of memory"));
    }
    let mem = memory(ctx);
    mem.write(ctx.as_context_mut(), ptr as usize, bytes)?;
    mem.write(ctx.as_context_mut(), ptr as usize + bytes.len(), &[0])?;
    Ok(ptr)
}

fn free(ctx: &mut impl AsContextMut<Data = State>, ptr: i32) -> Result<()> {
    call(ctx, "free", &[Val::I32(ptr)])?;
    Ok(())
}

fn push_string(ctx: &mut impl AsContextMut<Data = State>, l: i32, s: &str) -> Result<()> {
    let ptr = alloc_bytes(ctx, s.as_bytes())?;
    call(
        ctx,
        "lua_pushlstring",
        &[Val::I32(l), Val::I32(ptr), Val::I32(s.len() as i32)],
    )?;
    free(ctx, ptr)
}

fn set_global(ctx: &mut impl AsContextMut<Data = State>, l: i32, name: &str) -> Result<()> {
    let ptr = alloc_bytes(ctx, name.as_bytes())?;
    call(ctx, "lua_setglobal", &[Val::I32(l), Val::I32(ptr)])?;
    free(ctx, ptr)
}

/// The string at stack index `index`, if it is one (or a number).
fn to_string(
    ctx: &mut impl AsContextMut<Data = State>,
    l: i32,
    index: i32,
) -> Result<Option<String>> {
    let len_ptr = call_i32(ctx, "malloc", &[Val::I32(4)])?;
    let ptr = call_i32(
        ctx,
        "lua_tolstring",
        &[Val::I32(l), Val::I32(index), Val::I32(len_ptr)],
    )?;
    let mem = memory(ctx);
    let mut len_bytes = [0u8; 4];
    mem.read(ctx.as_context(), len_ptr as usize, &mut len_bytes)?;
    free(ctx, len_ptr)?;
    if ptr == 0 {
        return Ok(None);
    }
    let mut bytes = vec![0u8; u32::from_le_bytes(len_bytes) as usize];
    mem.read(ctx.as_context(), ptr as usize, &mut bytes)?;
    Ok(Some(String::from_utf8_lossy(&bytes).into_owned()))
}

fn to_integer(ctx: &mut impl AsContextMut<Data = State>, l: i32, index: i32) -> Result<i64> {
    Ok(call(
        ctx,
        "lua_tointegerx",
        &[Val::I32(l), Val::I32(index), Val::I32(0)],
    )?[0]
        .unwrap_i64())
}

// ---------------------------------------------------------------- emscripten imports

/// Stand-ins for the emscripten JS glue. Scripts run sandboxed (no io, os,
/// package), so file and system calls are never needed and simply fail.
fn define_imports(linker: &mut Linker<State>, module: &Module) -> Result<()> {
    for import in module.imports() {
        let (module_name, name) = (import.module().to_string(), import.name().to_string());
        let Some(ty) = import.ty().func().cloned() else {
            continue;
        };
        let import_name = name.clone();
        linker.func_new(
            &module_name,
            &name,
            ty,
            move |mut caller, params, results| {
                match import_name.as_str() {
                    "abort" | "exit" => Err(anyhow!("Lua runtime called {import_name}")),
                    "_emscripten_throw_longjmp" => Err(anyhow::Error::new(LongJmp)),
                    // setjmp: call the function; if it longjmps, unwind to here the
                    // way emscripten's JS invoke_* wrapper does.
                    "invoke_vii" => {
                        let sp = call(&mut caller, "stackSave", &[])?[0];
                        let instance = caller.data().instance.expect("instantiated");
                        let table = instance
                            .get_table(&mut caller, "__indirect_function_table")
                            .ok_or_else(|| anyhow!("no function table"))?;
                        let func = table
                            .get(&mut caller, params[0].unwrap_i32() as u32 as u64)
                            .and_then(|r| r.as_func().flatten().copied())
                            .ok_or_else(|| anyhow!("invoke_vii: no function at index"))?;
                        match func.call(&mut caller, &params[1..3], &mut []) {
                            Ok(()) => Ok(()),
                            Err(error) if is_longjmp(&error) => {
                                call(&mut caller, "stackRestore", &[sp])?;
                                call(&mut caller, "setThrew", &[Val::I32(1), Val::I32(0)])?;
                                Ok(())
                            }
                            Err(error) => Err(error),
                        }
                    }
                    // Lua seeds its string hashing from the time: every host starts at 0.
                    "emscripten_date_now" => {
                        results[0] = Val::F64(0f64.to_bits());
                        Ok(())
                    }
                    "_emscripten_get_now_is_monotonic" => {
                        results[0] = Val::I32(1);
                        Ok(())
                    }
                    "emscripten_resize_heap" => {
                        let requested = params[0].unwrap_i32() as u32 as u64;
                        let mem = memory(&mut caller);
                        let current = mem.data_size(&caller) as u64;
                        let pages = requested.saturating_sub(current).div_ceil(65536);
                        results[0] = Val::I32(mem.grow(&mut caller, pages).is_ok() as i32);
                        Ok(())
                    }
                    // stdout/stderr writes: report them as written, drop them.
                    "fd_write" => {
                        let (iovs, count, written_ptr) = (
                            params[1].unwrap_i32() as usize,
                            params[2].unwrap_i32() as usize,
                            params[3].unwrap_i32() as usize,
                        );
                        let mem = memory(&mut caller);
                        let mut total: u32 = 0;
                        for i in 0..count {
                            let mut len = [0u8; 4];
                            mem.read(&caller, iovs + i * 8 + 4, &mut len)?;
                            total += u32::from_le_bytes(len);
                        }
                        mem.write(&mut caller, written_ptr, &total.to_le_bytes())?;
                        results[0] = Val::I32(0);
                        Ok(())
                    }
                    "environ_sizes_get" => {
                        let mem = memory(&mut caller);
                        mem.write(
                            &mut caller,
                            params[0].unwrap_i32() as usize,
                            &0u32.to_le_bytes(),
                        )?;
                        mem.write(
                            &mut caller,
                            params[1].unwrap_i32() as usize,
                            &0u32.to_le_bytes(),
                        )?;
                        results[0] = Val::I32(0);
                        Ok(())
                    }
                    // Everything else: syscalls fail with ENOSYS, the rest return 0.
                    other => {
                        for result in results.iter_mut() {
                            *result = match result {
                                Val::I64(_) => Val::I64(0),
                                Val::F64(_) => Val::F64(0),
                                Val::F32(_) => Val::F32(0),
                                _ if other.starts_with("__syscall") => Val::I32(-52),
                                _ if other.starts_with("fd_") => Val::I32(8),
                                _ => Val::I32(0),
                            };
                        }
                        Ok(())
                    }
                }
            },
        )?;
    }
    Ok(())
}

// ---------------------------------------------------------------- host functions

type HostFn = fn(&mut Caller<'_, State>, i32) -> Result<i32>;

/// Raises `message` as a Lua error from inside a host function.
fn raise(caller: &mut Caller<'_, State>, l: i32, message: &str) -> Result<i32> {
    push_string(caller, l, message)?;
    call(caller, "lua_error", &[Val::I32(l)])?;
    Err(anyhow!("lua_error returned"))
}

fn string_arg(caller: &mut Caller<'_, State>, l: i32, index: i32) -> Result<String> {
    Ok(to_string(caller, l, index)?.unwrap_or_default())
}

const HOST_FUNCTIONS: &[(&str, HostFn)] = &[
    ("__rl_random_float", |caller, l| {
        let value = caller.data_mut().host.random_float();
        call(
            caller,
            "lua_pushnumber",
            &[Val::I32(l), Val::F64(value.to_bits())],
        )?;
        Ok(1)
    }),
    ("__rl_random_int", |caller, l| {
        let (min, max) = (to_integer(caller, l, 1)?, to_integer(caller, l, 2)?);
        match caller.data_mut().host.random_int(min, max) {
            Ok(value) => {
                call(caller, "lua_pushinteger", &[Val::I32(l), Val::I64(value)])?;
                Ok(1)
            }
            Err(message) => raise(caller, l, &message),
        }
    }),
    ("__rl_shuffle_indexes", |caller, l| {
        let (length, start) = (to_integer(caller, l, 1)?, to_integer(caller, l, 2)?);
        match caller.data_mut().host.shuffle_indexes(length, start) {
            Ok(json) => {
                push_string(caller, l, &json)?;
                Ok(1)
            }
            Err(message) => raise(caller, l, &message),
        }
    }),
    ("__rl_piece_meta", |caller, l| {
        let (piece_type, piece_id) = (string_arg(caller, l, 1)?, string_arg(caller, l, 2)?);
        let json = caller.data_mut().host.piece_meta(&piece_type, &piece_id);
        push_string(caller, l, &json)?;
        Ok(1)
    }),
    ("__rl_available_pieces", |caller, l| {
        let piece_type = string_arg(caller, l, 1)?;
        let json = caller.data_mut().host.available_pieces(&piece_type);
        push_string(caller, l, &json)?;
        Ok(1)
    }),
    ("__rl_require_source", |caller, l| {
        let (path, from_path) = (string_arg(caller, l, 1)?, string_arg(caller, l, 2)?);
        let json = caller.data_mut().host.require_source(&path, &from_path);
        push_string(caller, l, &json)?;
        Ok(1)
    }),
    ("__rl_log", |caller, l| {
        let message = string_arg(caller, l, 1)?;
        caller.data_mut().host.log(&message);
        Ok(0)
    }),
];

// ---------------------------------------------------------------- run

fn run_runner(script: &Script, host: Box<dyn LuaHost>) -> Result<String> {
    let (engine, module) = engine_and_module();
    let mut store = Store::new(
        engine,
        State {
            host,
            instance: None,
        },
    );
    let mut linker = Linker::new(engine);
    define_imports(&mut linker, module)?;
    let instance = linker.instantiate(&mut store, module)?;
    store.data_mut().instance = Some(instance);
    call(&mut store, "emscripten_stack_init", &[])?;
    call(&mut store, "__wasm_call_ctors", &[])?;

    let l = call_i32(&mut store, "luaL_newstate", &[])?;
    if l == 0 {
        return Err(anyhow!("luaL_newstate failed"));
    }
    call(&mut store, "luaL_openlibs", &[Val::I32(l)])?;

    for (name, value) in [
        ("__rl_script", script.source),
        ("__rl_method", script.method),
        ("__rl_entry_path", script.entry_path),
        ("__rl_input", script.input_json),
    ] {
        push_string(&mut store, l, value)?;
        set_global(&mut store, l, name)?;
    }

    let table = instance
        .get_table(&mut store, "__indirect_function_table")
        .ok_or_else(|| anyhow!("no function table"))?;
    for (name, function) in HOST_FUNCTIONS {
        let function = *function;
        let ty = FuncType::new(engine, [ValType::I32], [ValType::I32]);
        let func = Func::new(&mut store, ty, move |mut caller, params, results| {
            results[0] = Val::I32(function(&mut caller, params[0].unwrap_i32())?);
            Ok(())
        });
        let index = table.grow(&mut store, 1, Ref::Func(Some(func)))?;
        call(
            &mut store,
            "lua_pushcclosure",
            &[Val::I32(l), Val::I32(index as i32), Val::I32(0)],
        )?;
        set_global(&mut store, l, name)?;
    }

    let source = alloc_bytes(&mut store, RUNNER_LUA.as_bytes())?;
    let chunk_name = alloc_bytes(&mut store, b"=runner.lua")?;
    let status = call_i32(
        &mut store,
        "luaL_loadbufferx",
        &[
            Val::I32(l),
            Val::I32(source),
            Val::I32(RUNNER_LUA.len() as i32),
            Val::I32(chunk_name),
            Val::I32(0),
        ],
    )?;
    if status != 0 {
        return Err(anyhow!(
            "runner.lua didn't load: {}",
            to_string(&mut store, l, -1)?.unwrap_or_default()
        ));
    }
    let status = call_i32(
        &mut store,
        "lua_pcallk",
        &[
            Val::I32(l),
            Val::I32(0),
            Val::I32(1),
            Val::I32(0),
            Val::I32(0),
            Val::I32(0),
        ],
    )?;
    let result = to_string(&mut store, l, -1)?.unwrap_or_default();
    if status != 0 {
        return Err(anyhow!("runner.lua failed: {result}"));
    }
    Ok(result)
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
                json!({ "ok": true, "source": { "path": "lib.lua", "type": "script", "content": "return { answer = 42 }" } }).to_string()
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
            Box::new(TestHost),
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
        // A Lua error is an emscripten longjmp: this exercises invoke_vii.
        let error = run("function main() local x = nil return x.y end").unwrap_err();
        assert!(error.contains("attempt to index a nil value"), "{error}");
    }

    #[test]
    fn iterates_pairs_in_order_and_uses_host_functions() {
        let result = run("function main() local t = { c = 1, a = 2, [3] = 3, b = 4 } local o = {} for k in pairs(t) do o[#o+1] = tostring(k) end
            return { o, math.random(5), getPieceMeta('x', 'hero').id, getAvailablePieces('x'), require('lib.lua').answer } end");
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
}
