//! Canonical JSON (room protocol 2.2): what's signed, hashed, encrypted and
//! compared. Must produce exactly the bytes the TypeScript
//! `canonicalJSONStringify` does.

use serde_json::{Map, Number, Value};
use std::cmp::Ordering;

/// Writes `value` canonically: object keys sorted by UTF-16 code units (JS's
/// default sort), no whitespace, strings escaped and numbers formatted the
/// way ECMAScript `JSON.stringify` does.
pub fn to_string(value: &Value) -> String {
    let mut out = String::new();
    write_value(value, &mut out);
    out
}

/// sha256(utf8(canonical(value))) as lowercase hex - e.g. the lock config hash.
pub fn sha256_hex(value: &Value) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(to_string(value).as_bytes()))
}

/// Orders strings the way JavaScript's default `Array.prototype.sort` does:
/// by UTF-16 code units. That differs from Rust's `str` (UTF-8 byte) order
/// for characters at U+E000..=U+FFFF next to characters above U+FFFF.
pub fn cmp_utf16(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

fn write_value(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(true) => out.push_str("true"),
        Value::Bool(false) => out.push_str("false"),
        Value::Number(number) => out.push_str(&js_number(number)),
        Value::String(string) => write_string(string, out),
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_value(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => write_object(map, out),
    }
}

fn write_object(map: &Map<String, Value>, out: &mut String) {
    let mut keys: Vec<&String> = map.keys().collect();
    keys.sort_by(|a, b| cmp_utf16(a, b));
    out.push('{');
    for (index, key) in keys.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        write_string(key, out);
        out.push(':');
        write_value(&map[*key], out);
    }
    out.push('}');
}

/// `JSON.stringify` string escaping: `"`, `\`, the short escapes for
/// \b \f \n \r \t, `\u00xx` for other control characters, and everything
/// else (U+2028, U+007F, non-ASCII) written as is.
fn write_string(string: &str, out: &mut String) {
    out.push('"');
    for ch in string.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0C}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
}

/// ECMAScript `Number::toString` for a JSON number.
pub fn js_number(number: &Number) -> String {
    if let Some(integer) = number.as_i64() {
        return integer.to_string();
    }
    if let Some(integer) = number.as_u64() {
        return js_float(integer as f64);
    }
    js_float(number.as_f64().unwrap_or(0.0))
}

/// ECMAScript `Number::toString(x)` for a finite double: the shortest digits
/// that round-trip (ryu gives the same digits JS does), laid out by the
/// spec's rules for where the decimal point and exponent go.
pub fn js_float(x: f64) -> String {
    if x == 0.0 {
        return "0".to_string(); // also covers -0
    }
    if !x.is_finite() {
        return "null".to_string(); // what JSON.stringify writes
    }
    let negative = x < 0.0;
    let mut buffer = ryu::Buffer::new();
    let formatted = buffer.format_finite(x.abs());

    // ryu writes "123.0", "0.001", "1.5e-7" or "1e21": split into the digit
    // string `s` (no leading or trailing zeros) and `n`, the decimal point
    // position, so that x = 0.s * 10^n.
    let (mantissa, exponent) = match formatted.split_once('e') {
        Some((m, e)) => (m, e.parse::<i32>().unwrap()),
        None => (formatted, 0),
    };
    let (int_part, frac_part) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let all_digits = format!("{int_part}{frac_part}");
    let leading_zeros = all_digits.len() - all_digits.trim_start_matches('0').len();
    let digits = all_digits.trim_start_matches('0').trim_end_matches('0');
    let n = int_part.len() as i32 - leading_zeros as i32 + exponent;
    let k = digits.len() as i32;

    let body = if k <= n && n <= 21 {
        format!("{digits}{}", "0".repeat((n - k) as usize))
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat((-n) as usize))
    } else {
        let e = n - 1;
        let sign = if e < 0 { '-' } else { '+' };
        if k == 1 {
            format!("{digits}e{sign}{}", e.abs())
        } else {
            format!("{}.{}e{sign}{}", &digits[..1], &digits[1..], e.abs())
        }
    };
    if negative {
        format!("-{body}")
    } else {
        body
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn sorts_keys_by_utf16_code_units() {
        // U+1F600 is D83D DE00 in UTF-16, so it sorts before U+E000 - the
        // opposite of UTF-8 byte order.
        let value = json!({ "\u{E000}": 1, "😀": 2, "b": 3, "a": 4, "10": 5, "9": 6 });
        assert_eq!(
            to_string(&value),
            "{\"10\":5,\"9\":6,\"a\":4,\"b\":3,\"😀\":2,\"\u{E000}\":1}"
        );
    }

    #[test]
    fn escapes_like_json_stringify() {
        let value = json!("q\" b\\ \u{08}\u{0C}\n\r\t \u{01}\u{1f}\u{7f} \u{2028}");
        assert_eq!(
            to_string(&value),
            "\"q\\\" b\\\\ \\b\\f\\n\\r\\t \\u0001\\u001f\u{7f} \u{2028}\""
        );
    }

    #[test]
    fn formats_numbers_like_javascript() {
        for (x, expected) in [
            (1.0, "1"),
            (-0.0, "0"),
            (2.5, "2.5"),
            (0.1, "0.1"),
            (123.456, "123.456"),
            (1e21, "1e+21"),
            (1e20, "100000000000000000000"),
            (1.5e-7, "1.5e-7"),
            (0.000001, "0.000001"),
            (1e-7, "1e-7"),
            (-1234.5, "-1234.5"),
            (0.9676162453782192, "0.9676162453782192"),
        ] {
            assert_eq!(js_float(x), expected, "{x}");
        }
        assert_eq!(
            to_string(&json!([9007199254740991i64, -42, 2.0])),
            "[9007199254740991,-42,2]"
        );
    }
}
