//! Joins one relay room and prints the outcome - a thin command-line wrapper
//! around relay_client::run_room, used by the live-relay test in
//! core/machine-conformance.
//!
//! Reads one JSON object on stdin:
//!   { relayUrl, roomId, privateKey, playerSelections, lock, gameControlled?,
//!     piecesFolder, bundledFolders? }
//! Prints `{"ok":true,"finalSelection":...,"downloadResults":...}` or
//! `{"ok":false,"error":"..."}` on stdout; room events go to stderr.

use roster_lock::core::pieces::{Filesystem, LocalPieceStore};
use roster_lock::core::room::RoomEvent;
use roster_lock::core::Error;
use roster_lock::default_download_plugins;
use roster_lock::filesystem::StdFilesystem;
use roster_lock::relay_client::{default_script_runners, run_room, RoomRequest};
use serde_json::{json, Value};
use std::io::Read;
use std::sync::{Arc, Mutex};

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
    let open =
        |folder: &str| StdFilesystem::new(folder).map_err(|e| Error::new(format!("{folder}: {e}")));
    let bundled = input["bundledFolders"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(|folder| open(folder).map(|fs| Box::new(fs) as Box<dyn Filesystem>))
        .collect::<Result<Vec<_>, Error>>()?;
    let store = LocalPieceStore::new(
        Box::new(open(&text("piecesFolder")?)?),
        default_download_plugins(),
        bundled,
    );
    let result = run_room(
        &request,
        default_script_runners(),
        Arc::new(Mutex::new(store)),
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
