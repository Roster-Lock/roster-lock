//! TypeScript/JavaScript selection scripts (feature `untrusted-script-ts`):
//! QuickJS (quickjs-ng, through rquickjs) with types removed by oxc - the
//! native counterpart of plugins/untrusted/script/ts. See
//! docs/v2/rust-sdk.md section 5.2.
//!
//! Every run gets a fresh runtime and context. The context is built without
//! `Date`, `performance` and `WeakRef`/`FinalizationRegistry`: QuickJS reads
//! the clock and the local time zone with no hook to fix them, and weak
//! references depend on when garbage collection runs. Gas is QuickJS's
//! interrupt handler, which it calls on an internal tick count (function
//! calls and backward jumps), so a given engine version always stops a
//! script at the same point.

use roster_lock_core::script::{
    canonical_script_path, ConfigParser, RequiredSource, RunnerFiles, ScriptGlobals,
};
use roster_lock_core::selection::ScriptRunner;
use rquickjs::context::intrinsic;
use rquickjs::loader::{ImportAttributes, Loader, Resolver};
use rquickjs::module::Declared;
use rquickjs::prelude::Rest;
use rquickjs::{
    CatchResultExt, CaughtError, Context, Ctx, Function, Module, Object, Runtime, Value,
};
use serde_json::Value as Json;
use std::cell::{Cell, RefCell};
use std::rc::Rc;

static PRELUDE_JS: &str = include_str!("prelude.js");

/// How many times QuickJS may call the interrupt handler before the script
/// is stopped - the TS runner's cap (`5_000_000 / 1024`).
const MAX_INTERRUPTS: u32 = 5_000_000 / 1024;
const GAS_ERROR: &str = "Script cycle limit exceeded";

/// The most memory one script run may use, the same as the Lua runner.
const MEMORY_LIMIT: usize = 256 * 1024 * 1024;

/// The intrinsics scripts get: everything QuickJS offers except `Date`,
/// `Performance`, `WeakRef` and `DOMException`.
type Intrinsics = (
    intrinsic::Eval,
    intrinsic::RegExpCompiler,
    intrinsic::RegExp,
    intrinsic::Json,
    intrinsic::Proxy,
    intrinsic::MapSet,
    intrinsic::TypedArrays,
    intrinsic::Promise,
);

/// What scripts reach outside the sandbox. JSON values cross as strings: the
/// prelude parses them inside the VM.
pub trait JsHost {
    /// A number in [0, 1).
    fn random_float(&mut self) -> f64;
    /// An integer in [min, max).
    fn random_int(&mut self, min: i64, max: i64) -> Result<i64, String>;
    /// A JSON array: shuffled 0..length.
    fn shuffle_indexes(&mut self, length: i64) -> Result<String, String>;
    /// A JSON object.
    fn piece_meta(&mut self, piece_type: &str, piece_id: &str) -> String;
    /// A JSON array of ids.
    fn available_pieces(&mut self, piece_type: &str) -> String;
    /// What `import` finds: `target` resolved against the importing module
    /// `from_path` (a leading "/" is the dictionary root).
    fn require_source(&mut self, target: &str, from_path: &str) -> Result<RequiredSource, String>;
    fn log(&mut self, message: &str);
}

/// One script run's inputs.
pub struct Script<'a> {
    pub source: &'a str,
    /// The entry function, usually "main".
    pub method: &'a str,
    /// The entry script's dictionary key, the base its imports resolve from.
    pub entry_path: &'a str,
    /// The ScriptPurposeInput as JSON.
    pub input_json: &'a str,
}

// ---------------------------------------------------------------- transpile

/// Removes TypeScript syntax (types, and compiles `enum`/`namespace`) and
/// leaves the rest as written - `transpileModule` to ESNext in the TS
/// runner. Returns the code and whether it is a module (has import/export).
pub fn transpile(source: &str, path: &str) -> Result<(String, bool), String> {
    use oxc_allocator::Allocator;
    use oxc_codegen::Codegen;
    use oxc_parser::Parser;
    use oxc_semantic::SemanticBuilder;
    use oxc_span::SourceType;
    use oxc_transformer::{TransformOptions, Transformer};

    let allocator = Allocator::default();
    let source_type = SourceType::ts().with_unambiguous(true);
    let parsed = Parser::new(&allocator, source, source_type).parse();
    if let Some(error) = parsed.errors.first() {
        return Err(format!("SyntaxError in {path}: {error}"));
    }
    let mut program = parsed.program;
    let is_module = program.source_type.is_module();
    let scoping = SemanticBuilder::new()
        .with_excess_capacity(2.0)
        .build(&program)
        .semantic
        .into_scoping();
    let transformed = Transformer::new(
        &allocator,
        std::path::Path::new(path),
        &TransformOptions::default(),
    )
    .build_with_scoping(scoping, &mut program);
    if let Some(error) = transformed.errors.first() {
        return Err(format!("SyntaxError in {path}: {error}"));
    }
    Ok((Codegen::new().build(&program).code, is_module))
}

/// A config file as a module: its value is the default export.
fn config_module(value: &Json) -> String {
    format!("export default ({value});")
}

// ---------------------------------------------------------------- modules

type SharedHost = Rc<RefCell<dyn JsHost>>;

/// Module names are script-dictionary keys. An import resolves relative to
/// the importing module; QuickJS caches modules by name and handles cycles.
struct DictionaryResolver(SharedHost);

impl Resolver for DictionaryResolver {
    fn resolve<'js>(
        &mut self,
        _ctx: &Ctx<'js>,
        base: &str,
        name: &str,
        _attributes: Option<ImportAttributes<'js>>,
    ) -> rquickjs::Result<String> {
        match self.0.borrow_mut().require_source(name, base) {
            Ok(RequiredSource::Script { path, .. } | RequiredSource::Config { path, .. }) => {
                Ok(path)
            }
            Err(message) => Err(rquickjs::Error::new_resolving_message(base, name, message)),
        }
    }
}

struct DictionaryLoader(SharedHost);

impl Loader for DictionaryLoader {
    fn load<'js>(
        &mut self,
        ctx: &Ctx<'js>,
        name: &str,
        _attributes: Option<ImportAttributes<'js>>,
    ) -> rquickjs::Result<Module<'js, Declared>> {
        let found = self
            .0
            .borrow_mut()
            .require_source(&format!("/{name}"), "")
            .map_err(|message| rquickjs::Error::new_loading_message(name, message))?;
        let code = match found {
            RequiredSource::Script { content, .. } => {
                transpile(&content, name)
                    .map_err(|message| rquickjs::Error::new_loading_message(name, message))?
                    .0
            }
            RequiredSource::Config { value, .. } => config_module(&value),
        };
        Module::declare(ctx.clone(), name, code)
    }
}

// ---------------------------------------------------------------- run

/// Runs `script` in a fresh QuickJS runtime and returns its result, or the
/// error a script (or the runtime) raised.
pub fn run_script<H: JsHost + 'static>(script: &Script, host: H) -> Result<Json, String> {
    let host: SharedHost = Rc::new(RefCell::new(host));
    let (code, is_module) = transpile(script.source, script.entry_path)?;

    let runtime = Runtime::new().map_err(|e| format!("QuickJS runtime failed: {e}"))?;
    runtime.set_memory_limit(MEMORY_LIMIT);
    let interrupts = Rc::new(Cell::new(0u32));
    {
        let interrupts = interrupts.clone();
        runtime.set_interrupt_handler(Some(Box::new(move || {
            interrupts.set(interrupts.get().saturating_add(1));
            interrupts.get() > MAX_INTERRUPTS
        })));
    }
    runtime.set_loader(
        DictionaryResolver(host.clone()),
        DictionaryLoader(host.clone()),
    );
    let context = Context::custom::<Intrinsics>(&runtime)
        .map_err(|e| format!("QuickJS context failed: {e}"))?;

    let result = context.with(|ctx| -> Result<String, String> {
        let fail = |error: CaughtError| -> String {
            if interrupts.get() > MAX_INTERRUPTS {
                GAS_ERROR.to_string()
            } else {
                error_message(error)
            }
        };
        let finish = install_globals(&ctx, &host, script.input_json)
            .catch(&ctx)
            .map_err(fail)?;

        let main: Value = if is_module {
            let module = Module::declare(ctx.clone(), script.entry_path, code)
                .catch(&ctx)
                .map_err(fail)?;
            let (module, evaluated) = module.eval().catch(&ctx).map_err(fail)?;
            evaluated.finish::<()>().catch(&ctx).map_err(fail)?;
            // An exported entry function, or one the module put on globalThis.
            let exported: Value = module
                .namespace()
                .and_then(|ns| ns.get(script.method))
                .catch(&ctx)
                .map_err(fail)?;
            if exported.is_function() {
                exported
            } else {
                ctx.globals().get(script.method).catch(&ctx).map_err(fail)?
            }
        } else {
            ctx.eval_with_options::<(), _>(code, eval_options(script.entry_path))
                .catch(&ctx)
                .map_err(fail)?;
            ctx.globals().get(script.method).catch(&ctx).map_err(fail)?
        };
        let Some(main) = main.as_function().cloned() else {
            return Err(format!("No {} function defined in script", script.method));
        };

        // Like the TS runner: main may return a value or a promise; run the
        // job queue until it settles.
        let returned: Value = main.call(()).catch(&ctx).map_err(fail)?;
        let value: Value = match returned.as_promise() {
            Some(promise) => promise.finish().catch(&ctx).map_err(fail)?,
            None => returned,
        };
        finish.call((value,)).catch(&ctx).map_err(fail)
    })?;
    serde_json::from_str(&result).map_err(|e| format!("script result was not JSON: {e}"))
}

fn eval_options(filename: &str) -> rquickjs::context::EvalOptions {
    let mut options = rquickjs::context::EvalOptions::default();
    options.global = true;
    options.strict = false;
    options.filename = Some(filename.to_string());
    options
}

/// Puts the host functions and inputs on `globalThis.__rl`, runs the
/// prelude, and returns the result encoder it leaves behind.
fn install_globals<'js>(
    ctx: &Ctx<'js>,
    host: &SharedHost,
    input_json: &str,
) -> rquickjs::Result<Function<'js>> {
    let api = Object::new(ctx.clone())?;
    api.set("input", input_json)?;
    let h = host.clone();
    api.set(
        "randomFloat",
        Function::new(ctx.clone(), move || h.borrow_mut().random_float())?,
    )?;
    let h = host.clone();
    api.set(
        "randomInt",
        Function::new(
            ctx.clone(),
            move |ctx: Ctx<'js>, min: f64, max: f64| -> rquickjs::Result<f64> {
                let (min, max) = (
                    integer(&ctx, "randomInt", min)?,
                    integer(&ctx, "randomInt", max)?,
                );
                let n = h
                    .borrow_mut()
                    .random_int(min, max)
                    .map_err(|e| throw(&ctx, &e))?;
                Ok(n as f64)
            },
        )?,
    )?;
    let h = host.clone();
    api.set(
        "shuffleIndexes",
        Function::new(
            ctx.clone(),
            move |ctx: Ctx<'js>, length: f64| -> rquickjs::Result<String> {
                let length = integer(&ctx, "shuffleIndexes", length)?;
                h.borrow_mut()
                    .shuffle_indexes(length)
                    .map_err(|e| throw(&ctx, &e))
            },
        )?,
    )?;
    let h = host.clone();
    api.set(
        "pieceMeta",
        Function::new(ctx.clone(), move |piece_type: String, piece_id: String| {
            h.borrow_mut().piece_meta(&piece_type, &piece_id)
        })?,
    )?;
    let h = host.clone();
    api.set(
        "availablePieces",
        Function::new(ctx.clone(), move |piece_type: String| {
            h.borrow_mut().available_pieces(&piece_type)
        })?,
    )?;
    let h = host.clone();
    api.set(
        "log",
        Function::new(ctx.clone(), move |message: Rest<String>| {
            h.borrow_mut().log(&message.0.join(" "))
        })?,
    )?;
    ctx.globals().set("__rl", api)?;
    ctx.eval_with_options::<(), _>(PRELUDE_JS, eval_options("prelude.js"))?;
    let finish: Function = ctx.globals().get("__rl_finish")?;
    ctx.globals().remove("__rl_finish")?;
    Ok(finish)
}

fn integer(ctx: &Ctx<'_>, name: &str, n: f64) -> rquickjs::Result<i64> {
    if n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0 {
        Ok(n as i64)
    } else {
        Err(throw(ctx, &format!("{name}: expected an integer, got {n}")))
    }
}

fn throw(ctx: &Ctx<'_>, message: &str) -> rquickjs::Error {
    rquickjs::Exception::throw_message(ctx, message)
}

fn error_message(error: CaughtError<'_>) -> String {
    match error {
        CaughtError::Exception(exception) => exception
            .message()
            .unwrap_or_else(|| "Unknown Error".to_string()),
        CaughtError::Value(value) => match value.as_string() {
            Some(s) => s.to_string().unwrap_or_default(),
            None => format!("{value:?}"),
        },
        CaughtError::Error(error) => error.to_string(),
    }
}

// ---------------------------------------------------------------- lock scripts

/// The runner's file names, as in the TS runner.
pub const TS_FILES: RunnerFiles<'static> = RunnerFiles {
    extensions: &[".ts", ".js"],
    directory_files: &["index.ts", "index.js"],
};

impl JsHost for ScriptGlobals {
    fn random_float(&mut self) -> f64 {
        ScriptGlobals::random_float(self)
    }
    fn random_int(&mut self, min: i64, max: i64) -> Result<i64, String> {
        ScriptGlobals::random_int(self, min, max).map_err(|e| e.to_string())
    }
    fn shuffle_indexes(&mut self, length: i64) -> Result<String, String> {
        ScriptGlobals::shuffle_indexes(self, length, 0)
            .map(|indexes| Json::from(indexes).to_string())
            .map_err(|e| e.to_string())
    }
    fn piece_meta(&mut self, piece_type: &str, piece_id: &str) -> String {
        ScriptGlobals::piece_meta(self, piece_type, piece_id).to_string()
    }
    fn available_pieces(&mut self, piece_type: &str) -> String {
        Json::from(ScriptGlobals::available_pieces(self, piece_type)).to_string()
    }
    fn require_source(&mut self, target: &str, from_path: &str) -> Result<RequiredSource, String> {
        ScriptGlobals::require_source(self, target, from_path).map_err(|e| e.to_string())
    }
    fn log(&mut self, _message: &str) {}
}

/// Runs the lock's script `entry_src` for `purpose` (a ScriptPurposeInput),
/// the way plugin-runtime's runUntrustedScript does with the TS runner.
pub fn run_lock_script(
    config: &Json,
    purpose: &Json,
    random_seeds: &[String],
    entry_src: &str,
    method: Option<&str>,
    config_parsers: &[&dyn ConfigParser],
) -> Result<Json, String> {
    let source = config["selection"]["scriptDictionary"][entry_src]["content"]
        .as_str()
        .ok_or_else(|| format!("Missing entry script {entry_src}"))?;
    if !TS_FILES
        .extensions
        .iter()
        .any(|ext| entry_src.ends_with(ext))
    {
        return Err(format!("Cannot run script of type {entry_src}"));
    }
    let globals = ScriptGlobals::new(config, purpose, random_seeds, &TS_FILES, config_parsers)
        .map_err(|e| e.to_string())?;
    let entry_path = canonical_script_path(entry_src);
    let script = Script {
        source,
        method: method.unwrap_or("main"),
        entry_path: &entry_path,
        input_json: &purpose.to_string(),
    };
    run_script(&script, globals)
}

/// Runs a lock's TS/JS scripts for runSelection, with the config formats the
/// game enabled available to `import`.
#[derive(Default)]
pub struct TsScriptRunner {
    pub config_parsers: Vec<Box<dyn ConfigParser>>,
}

impl ScriptRunner for TsScriptRunner {
    fn run(
        &mut self,
        config: &Json,
        random_seeds: &[String],
        purpose: &Json,
        entry: &Json,
    ) -> Result<Json, roster_lock_core::Error> {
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
mod tests;
