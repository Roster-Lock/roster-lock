//! Joins one relay room and prints the outcome - a thin command-line wrapper
//! around relay_client::run_room, used by the live-relay test in
//! core/machine-conformance.
//!
//! Reads one JSON object on stdin:
//!   { relayUrl, roomId, privateKey, playerSelections, lock, gameControlled? }
//! Prints `{"ok":true,"finalSelection":...,"downloadResults":...}` or
//! `{"ok":false,"error":"..."}` on stdout; room events go to stderr.
//!
//! There's no piece store yet, so pieces are reported as already present.

use roster_lock::core::room::RoomEvent;
use roster_lock::core::Error;
use roster_lock::relay_client::{default_script_runners, run_room, PieceStore, RoomRequest};
use serde_json::{json, Map, Value};
use std::io::Read;
use std::sync::{Arc, Mutex};

/// Reports each selected piece (top level) as present, without touching
/// disk. A stand-in until the piece store exists.
struct PretendPresent;

impl PieceStore for PretendPresent {
    fn ensure_pieces(
        &mut self,
        lock: &Value,
        final_selection: &Value,
        _report: &mut dyn FnMut(Value),
    ) -> Result<Value, Error> {
        let mut results = Map::new();
        for (piece_type, selection) in final_selection.as_object().into_iter().flatten() {
            let lists: Vec<&Value> = match selection["type"].as_str() {
                Some("shared") => vec![&selection["value"]],
                _ => selection["value"]
                    .as_object()
                    .map(|m| m.values().collect())
                    .unwrap_or_default(),
            };
            let entries = results
                .entry(piece_type.clone())
                .or_insert_with(|| json!({}));
            for piece in lists.into_iter().filter_map(Value::as_array).flatten() {
                let id = piece["id"].as_str().unwrap_or_default();
                let version = lock["rosters"][piece_type]
                    .as_array()
                    .and_then(|r| r.iter().find(|p| p["id"].as_str() == Some(id)))
                    .map(|p| json!({ "logic": p["version"]["logic"], "media": p["version"]["media"] }))
                    .unwrap_or(json!({}));
                entries[id] = json!({ "pieceType": piece_type, "pieceId": id, "pieceVersions": version, "folder": "", "origin": "indexed" });
            }
        }
        Ok(Value::Object(results))
    }
}

fn run() -> Result<Value, Error> {
    let mut input = String::new();
    std::io::stdin()
        .read_to_string(&mut input)
        .map_err(|e| Error::new(e.to_string()))?;
    let input: Value =
        serde_json::from_str(&input).map_err(|e| Error::new(format!("bad input: {e}")))?;
    let text = |name: &str| {
        input[name]
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| Error::new(format!("missing {name}")))
    };
    let request = RoomRequest {
        relay_url: text("relayUrl")?,
        room_id: text("roomId")?,
        private_key_hex: text("privateKey")?,
        player_selections: input["playerSelections"].clone(),
        lock: input["lock"].clone(),
        game_controlled: input.get("gameControlled").cloned().unwrap_or(json!({})),
    };
    let result = run_room(
        &request,
        default_script_runners(),
        Arc::new(Mutex::new(PretendPresent)),
        |event| {
            let line = match event {
                RoomEvent::Phase(phase) => format!("phase {}", phase.name()),
                RoomEvent::PeerDownload(update) => format!("peer download {update}"),
                RoomEvent::Completed { .. } => "completed".to_string(),
                RoomEvent::Failed(reason) => format!("failed: {reason}"),
            };
            eprintln!("[roster-lock-room] {line}");
        },
    )?;
    Ok(
        json!({ "ok": true, "finalSelection": result.final_selection, "downloadResults": result.download_results }),
    )
}

fn main() {
    let output = run().unwrap_or_else(|error| json!({ "ok": false, "error": error.to_string() }));
    println!("{output}");
}
