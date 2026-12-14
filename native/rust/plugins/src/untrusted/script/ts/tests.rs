use super::*;
use serde_json::json;

struct TestHost;
impl JsHost for TestHost {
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
    fn shuffle_indexes(&mut self, length: i64) -> Result<String, String> {
        Ok(serde_json::to_string(&(0..length).collect::<Vec<_>>()).unwrap())
    }
    fn piece_meta(&mut self, _: &str, id: &str) -> String {
        json!({ "id": id }).to_string()
    }
    fn available_pieces(&mut self, _: &str) -> String {
        "[\"a\",\"b\"]".into()
    }
    fn require_source(&mut self, target: &str, from: &str) -> Result<RequiredSource, String> {
        let path = if let Some(root) = target.strip_prefix('/') {
            root.to_string()
        } else if let Some(rel) = target.strip_prefix("./") {
            match from.rsplit_once('/') {
                Some((dir, _)) => format!("{dir}/{rel}"),
                None => rel.to_string(),
            }
        } else {
            target.to_string()
        };
        let path = if path.contains('.') {
            path
        } else {
            format!("{path}.ts")
        };
        match path.as_str() {
            "lib.ts" => Ok(RequiredSource::Script {
                path,
                content: "export const answer: number = 42; export enum Side { Left = 1, Right }"
                    .into(),
            }),
            "data.json" => Ok(RequiredSource::Config {
                path,
                value: json!({ "n": 7 }),
            }),
            _ => Err(format!("Module not found: {target}")),
        }
    }
    fn log(&mut self, _: &str) {}
}

fn run(source: &str) -> Result<Json, String> {
    let input =
        json!({ "type": "global-validation", "pieceTypes": ["x"], "users": [], "input": {} })
            .to_string();
    run_script(
        &Script {
            source,
            method: "main",
            entry_path: "main.ts",
            input_json: &input,
        },
        TestHost,
    )
}

#[test]
fn runs_a_typescript_script() {
    assert_eq!(
        run("interface P { a: boolean } function main(): unknown[] { const p: P = { a: true }; return [1, 'two', p, pieceTypes]; }"),
        Ok(json!([1, "two", { "a": true }, ["x"]]))
    );
}

#[test]
fn runs_plain_javascript_and_async_main() {
    assert_eq!(
        run("async function main() { await null; return scriptPurpose; }"),
        Ok(json!("global-validation"))
    );
    assert_eq!(run("function main() {}"), Ok(Json::Null));
}

#[test]
fn compiles_enums_and_namespaces() {
    assert_eq!(
        run("enum Color { Red, Green } namespace N { export const x = 3 } function main() { return [Color.Green, Color[0], N.x]; }"),
        Ok(json!([1, "Red", 3]))
    );
}

#[test]
fn uses_host_functions() {
    assert_eq!(
        run("function main() { return [Math.random(), randomFloat(), randomInt(1, 5), shuffleIndexes(3), getPieceMeta('x', 'hero').id, getAvailablePieces('x')]; }"),
        Ok(json!([0.25, 0.25, 4, [0, 1, 2], "hero", ["a", "b"]]))
    );
}

#[test]
fn imports_modules_and_configs() {
    assert_eq!(
        run("import { answer, Side } from './lib'; import data from '/data.json'; export function main() { return [answer, Side.Right, data.n]; }"),
        Ok(json!([42, 2, 7]))
    );
}

#[test]
fn reports_import_errors() {
    let error = run("import x from './missing'; export function main() { return x; }").unwrap_err();
    assert!(error.contains("Module not found: ./missing"), "{error}");
}

#[test]
fn reports_script_errors() {
    let error = run("function main() { const x: any = null; return x.y; }").unwrap_err();
    assert!(error.contains("cannot read property"), "{error}");
    assert_eq!(
        run("function main() { throw 'plain'; }"),
        Err("plain".into())
    );
    let error = run("function main( {").unwrap_err();
    assert!(error.starts_with("SyntaxError"), "{error}");
    assert_eq!(
        run("const x = 1;"),
        Err("No main function defined in script".into())
    );
}

#[test]
fn host_errors_become_js_errors() {
    let error = run("function main() { return randomInt(5, 1); }").unwrap_err();
    assert!(
        error.contains("min must not be greater than max"),
        "{error}"
    );
    let error = run("function main() { return randomInt(1.5, 3); }").unwrap_err();
    assert!(error.contains("expected an integer"), "{error}");
}

#[test]
fn enforces_the_gas_limit_uncatchably() {
    assert_eq!(
        run("function main() { while (true) {} }"),
        Err(GAS_ERROR.into())
    );
    assert_eq!(
        run("function main() { for (;;) { try { while (true) {} } catch (e) {} } }"),
        Err(GAS_ERROR.into())
    );
    assert_eq!(
        run("async function main() { await null; while (true) {} }"),
        Err(GAS_ERROR.into())
    );
}

#[test]
fn gas_stops_at_the_same_point_every_run() {
    // The interrupt handler runs on QuickJS's tick count, not a clock, so the
    // cap falls on the same iteration every time. Pinned for rquickjs 0.15.0
    // (quickjs-ng 0.18.0) - an engine update that moves it changes
    // runtimeVersion.
    let count = |n: u64| {
        run(&format!(
            "function main() {{ let n = 0; for (let i = 0; i < {n}; i++) n++; return n; }}"
        ))
    };
    for _ in 0..2 {
        assert_eq!(count(24_409_982), Ok(json!(24_409_982)));
        assert_eq!(count(24_409_983), Err(GAS_ERROR.into()));
    }
}

#[test]
fn has_no_clock_or_weak_references() {
    assert_eq!(
        run("function main() { return [typeof Date, typeof performance, typeof WeakRef, typeof FinalizationRegistry]; }"),
        Ok(json!(["undefined", "undefined", "undefined", "undefined"]))
    );
}

#[test]
fn script_cannot_hijack_result_encoding() {
    assert_eq!(
        run("JSON.stringify = () => '\"hijacked\"'; function main() { return { ok: 1 }; }"),
        Ok(json!({ "ok": 1 }))
    );
    assert_eq!(
        run("function main() { return typeof __rl_finish + typeof __rl; }"),
        Ok(json!("undefinedundefined"))
    );
}

#[test]
fn limits_memory() {
    let error = run("function main() { const a = []; for (let i = 0; i < 1000; i++) a.push('x'.repeat(10000000) + i); }").unwrap_err();
    assert!(error.to_lowercase().contains("memory"), "{error}");
}
