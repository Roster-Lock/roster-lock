//! The conformance adapter: answers the machine conformance suite's
//! JSON-lines requests (core/machine-conformance/src/adapter-protocol.ts)
//! by calling this crate's own code. It only decodes, dispatches and
//! encodes - any logic here would be testing the adapter, not the library.

use base64::Engine;
use roster_lock::core::room::{Job, Room, RoomEvent, RoomMachine, RoomSecrets, RoomSetup};
use roster_lock::core::Error;
use roster_lock::core::{canonical_json, crypto, piece_version, prng, selection};
use roster_lock::plugins::untrusted::config::json::JsonConfig;
use roster_lock::plugins::untrusted::script::lua::LuaScriptRunner;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, Write};

const ADAPTER_PROTOCOL_VERSION: u64 = 1;

const OPS: &[&str] = &[
    "hello",
    "canonicalJson",
    "sha256Json",
    "signRoomAuth",
    "verifySignature",
    "aesGcmEncrypt",
    "aesGcmDecrypt",
    "pieceVersion",
    "prng",
    "runScript",
    "runSelection",
    "roomOpen",
    "roomFrame",
    "roomTick",
];

type Sessions = HashMap<String, Room>;

fn random_bytes<const N: usize>() -> [u8; N] {
    let mut bytes = [0u8; N];
    getrandom::getrandom(&mut bytes).expect("the OS random number generator failed");
    bytes
}

fn session<'a>(sessions: &'a mut Sessions, input: &Value) -> Result<&'a mut Room, Error> {
    let name = str_field(input, "session")?;
    sessions
        .get_mut(name)
        .ok_or_else(|| Error::new(format!("no room session {name}")))
}

/// Runs whatever jobs the room asked for, right away, then reports what the
/// room sent and announced. Downloads complete with no pieces: the piece
/// store isn't part of these checks.
fn room_step(room: &mut Room, now_ms: u64) -> Result<Value, Error> {
    loop {
        let jobs = room.jobs();
        if jobs.is_empty() {
            break;
        }
        for job in jobs {
            match job {
                Job::RunSelection {
                    id,
                    lock,
                    game_controlled,
                    user_inputs,
                } => {
                    let mut runner = LuaScriptRunner {
                        config_parsers: vec![Box::new(JsonConfig)],
                    };
                    let result = selection::run_selection(
                        &lock,
                        &game_controlled,
                        &user_inputs,
                        &mut runner,
                    );
                    room.complete_selection(id, result)?;
                }
                Job::EnsurePieces { id, .. } => {
                    room.complete_download(id, Ok(json!({})), now_ms)?
                }
            }
        }
    }
    let events: Vec<Value> = room
        .events()
        .into_iter()
        .map(|event| match event {
            RoomEvent::Phase(phase) => json!({ "type": "phase", "phase": phase.name() }),
            RoomEvent::PeerDownload(update) => json!({ "type": "peerDownload", "update": update }),
            RoomEvent::Completed { final_selection, download_results } => json!({
                "type": "completed", "finalSelection": final_selection, "downloadResults": download_results,
            }),
            RoomEvent::Failed(reason) => json!({ "type": "failed", "reason": reason }),
        })
        .collect();
    let outgoing: Vec<String> = room
        .outgoing()
        .iter()
        .map(|frame| frame.to_text())
        .collect();
    Ok(json!({ "outgoing": outgoing, "events": events }))
}

fn field<'a>(input: &'a Value, name: &str) -> Result<&'a Value, Error> {
    input
        .get(name)
        .ok_or_else(|| Error::new(format!("missing \"{name}\"")))
}

fn str_field<'a>(input: &'a Value, name: &str) -> Result<&'a str, Error> {
    field(input, name)?
        .as_str()
        .ok_or_else(|| Error::new(format!("\"{name}\" must be a string")))
}

fn int_field(input: &Value, name: &str) -> Result<i64, Error> {
    let value = field(input, name)?;
    value
        .as_i64()
        .or_else(|| {
            value
                .as_f64()
                .filter(|f| f.fract() == 0.0)
                .map(|f| f as i64)
        })
        .ok_or_else(|| Error::new(format!("\"{name}\" must be an integer")))
}

fn string_list(value: &Value) -> Result<Vec<String>, Error> {
    value
        .as_array()
        .ok_or_else(|| Error::new("expected an array of strings"))?
        .iter()
        .map(|s| {
            s.as_str()
                .map(str::to_string)
                .ok_or_else(|| Error::new("expected strings"))
        })
        .collect()
}

fn purpose_of(purpose: &Value) -> Result<prng::ScriptPurpose<'_>, Error> {
    match str_field(purpose, "type")? {
        "piece-user-validation" => Ok(prng::ScriptPurpose::PieceUserValidation {
            piece_type: str_field(purpose, "pieceType")?,
            user_id: str_field(purpose, "userId")?,
        }),
        "piece-merge" => Ok(prng::ScriptPurpose::PieceMerge {
            piece_type: str_field(purpose, "pieceType")?,
        }),
        "global-validation" => Ok(prng::ScriptPurpose::GlobalValidation),
        other => Err(Error::new(format!("Unknown Purpose {other}"))),
    }
}

fn handle(op: &str, input: &Value, sessions: &mut Sessions) -> Result<Value, Error> {
    match op {
        "roomOpen" => {
            let machines = field(input, "machines")?
                .as_array()
                .ok_or_else(|| Error::new("\"machines\" must be an array"))?
                .iter()
                .map(|m| {
                    Ok(RoomMachine {
                        public_key: str_field(m, "publicKey")?.to_string(),
                        player_count: int_field(m, "playerCount")? as usize,
                    })
                })
                .collect::<Result<Vec<_>, Error>>()?;
            let now_ms = int_field(input, "nowMs")? as u64;
            let mut room = Room::new(RoomSetup {
                machines,
                own_public_key: str_field(input, "ownPublicKey")?.to_string(),
                player_selections: field(input, "playerSelections")?.clone(),
                lock: field(input, "config")?.clone(),
                game_controlled: input.get("gameControlled").cloned().unwrap_or(json!({})),
                secrets: RoomSecrets {
                    commit_key: random_bytes(),
                    random_seed: random_bytes(),
                    iv: random_bytes(),
                },
                now_ms,
            })?;
            let step = room_step(&mut room, now_ms)?;
            sessions.insert(str_field(input, "session")?.to_string(), room);
            Ok(step)
        }
        "roomFrame" => {
            let now_ms = int_field(input, "nowMs")? as u64;
            let room = session(sessions, input)?;
            room.handle_frame(str_field(input, "frame")?, now_ms)?;
            room_step(room, now_ms)
        }
        "roomTick" => {
            let now_ms = int_field(input, "nowMs")? as u64;
            let room = session(sessions, input)?;
            room.tick(now_ms);
            room_step(room, now_ms)
        }
        "hello" => Ok(json!({
            "implementation": concat!("rust (roster-lock ", env!("CARGO_PKG_VERSION"), ")"),
            "protocolVersion": ADAPTER_PROTOCOL_VERSION,
            "ops": OPS,
            "scriptExtensions": [".lua"],
        })),
        "canonicalJson" => Ok(json!(canonical_json::to_string(field(input, "value")?))),
        "sha256Json" => Ok(json!(canonical_json::sha256_hex(field(input, "value")?))),
        "signRoomAuth" => {
            let message = crypto::room_auth_message(
                str_field(input, "roomId")?,
                str_field(input, "publicKey")?,
                int_field(input, "timestamp")?,
            );
            Ok(json!(crypto::sign(
                str_field(input, "privateKey")?,
                &message
            )?))
        }
        "verifySignature" => Ok(json!(crypto::verify(
            str_field(input, "publicKey")?,
            str_field(input, "signature")?,
            field(input, "message")?,
        ))),
        "aesGcmEncrypt" => Ok(json!(crypto::encrypt_json(
            str_field(input, "key")?,
            field(input, "value")?,
            roster_lock::random_iv(),
        )?)),
        "aesGcmDecrypt" => {
            crypto::decrypt_json(str_field(input, "key")?, str_field(input, "ciphertext")?)
        }
        "pieceVersion" => {
            let files = field(input, "files")?
                .as_array()
                .ok_or_else(|| Error::new("\"files\" must be an array"))?;
            let decoded = files
                .iter()
                .map(|file| {
                    let classification =
                        piece_version::Classification::parse(str_field(file, "classification")?)
                            .ok_or_else(|| Error::new("unknown classification"))?;
                    let content = base64::engine::general_purpose::STANDARD
                        .decode(str_field(file, "contentBase64")?)
                        .map_err(|e| Error::new(format!("bad base64: {e}")))?;
                    Ok((str_field(file, "path")?, classification, content))
                })
                .collect::<Result<Vec<_>, Error>>()?;
            let files: Vec<piece_version::PieceFile> = decoded
                .iter()
                .map(|(path, classification, content)| piece_version::PieceFile {
                    path,
                    classification: *classification,
                    content,
                })
                .collect();
            let version = piece_version::calculate(&files);
            Ok(json!({ "logic": version.logic, "media": version.media, "docs": version.docs }))
        }
        "prng" => {
            let seeds: Vec<String> = field(input, "randomSeeds")?
                .as_array()
                .ok_or_else(|| Error::new("\"randomSeeds\" must be an array"))?
                .iter()
                .map(|s| {
                    s.as_str()
                        .map(str::to_string)
                        .ok_or_else(|| Error::new("seeds must be strings"))
                })
                .collect::<Result<_, _>>()?;
            let mut rng = prng::ScriptRng::new(&purpose_of(field(input, "purpose")?)?, &seeds);
            let calls = field(input, "calls")?
                .as_array()
                .ok_or_else(|| Error::new("\"calls\" must be an array"))?;
            calls
                .iter()
                .map(|call| match str_field(call, "fn")? {
                    "float" => Ok(json!(rng.next_float())),
                    "int" => Ok(json!(
                        rng.next_int(int_field(call, "min")?, int_field(call, "max")?)?
                    )),
                    "shuffle" => Ok(json!(rng.shuffle_indexes(
                        int_field(call, "length")?,
                        int_field(call, "offset")?
                    )?)),
                    other => Err(Error::new(format!("unknown prng call {other}"))),
                })
                .collect::<Result<Vec<_>, Error>>()
                .map(Value::Array)
        }
        "runScript" => {
            let seeds = string_list(field(input, "randomSeeds")?)?;
            let entry = field(input, "entryScript")?;
            roster_lock::plugins::untrusted::script::lua::run_lock_script(
                field(input, "config")?,
                field(input, "purpose")?,
                &seeds,
                str_field(entry, "src")?,
                entry.get("method").and_then(Value::as_str),
                &[&JsonConfig],
            )
            .map_err(Error::new)
        }
        "runSelection" => roster_lock::core::selection::run_selection(
            field(input, "config")?,
            input.get("gameControlled").unwrap_or(&Value::Null),
            field(input, "userInputs")?,
            &mut LuaScriptRunner {
                config_parsers: vec![Box::new(JsonConfig)],
            },
        ),
        other => Err(Error::new(format!("unknown op {other}"))),
    }
}

/// When a request isn't valid JSON (e.g. a lone surrogate, which a Rust
/// string can't hold), still answer its id so the suite doesn't wait out a
/// timeout.
fn id_from_raw(line: &str) -> Option<u64> {
    let start = line.find("\"id\":")? + 5;
    line[start..]
        .trim_start()
        .split(|c: char| !c.is_ascii_digit())
        .next()?
        .parse()
        .ok()
}

fn main() {
    let mut sessions = Sessions::new();
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout().lock();
    // Lines end with "\n" only (U+2028 isn't a line break), which is how
    // BufRead::lines splits.
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let response = match serde_json::from_str::<Value>(&line) {
            Ok(request) => {
                let id = request.get("id").cloned().unwrap_or(Value::Null);
                let op = request.get("op").and_then(Value::as_str).unwrap_or("");
                match handle(
                    op,
                    request.get("input").unwrap_or(&Value::Null),
                    &mut sessions,
                ) {
                    Ok(output) => json!({ "id": id, "ok": true, "output": output }),
                    Err(error) => json!({ "id": id, "ok": false, "error": error.to_string() }),
                }
            }
            Err(error) => match id_from_raw(&line) {
                Some(id) => {
                    json!({ "id": id, "ok": false, "error": format!("request isn't valid JSON: {error}") })
                }
                None => {
                    eprintln!("unparseable request: {error}");
                    continue;
                }
            },
        };
        writeln!(stdout, "{response}").expect("stdout closed");
        stdout.flush().expect("stdout closed");
    }
}
