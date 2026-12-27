//! Roster Lock for Godot 4: two classes over the roster-lock crate.
//!
//! - `RosterLockPieces` (RefCounted): a pieces folder - `open({...})`.
//! - `RosterLockRoom` (Node): runs one room on a background thread and emits
//!   its events as signals from `_process`, on the main thread.
//! - `RosterLockDownload` (Node): downloads one piece of a lock outside a
//!   room (say, from a select screen), the same way.
//!
//! Requests and options are Dictionaries with the same fields the C
//! interface takes as JSON (native/rust/c/include/roster_lock.h). Godot
//! paths (`user://`, `res://`) are turned into real paths.

use godot::classes::{INode, Node, ProjectSettings};
use godot::prelude::*;
use roster_lock::core::pieces::{LocalPieceStore, PieceStore};
use roster_lock::core::room::RoomEvent;
use roster_lock::relay_client::{default_script_runners, spawn_room, RoomHandle, RoomRequest};
use serde_json::{Map, Number, Value};
use std::path::PathBuf;
use std::sync::{mpsc, Arc, Mutex};

struct RosterLockExtension;

#[gdextension]
unsafe impl ExtensionLibrary for RosterLockExtension {}

// ---------------------------------------------------------------- Variant <-> JSON

/// A Godot value as JSON. Whole-number floats become integers: JSON (and
/// the TS side) has one number type, and Godot's JSON.parse_string turns
/// every number into a float, so a lock loaded that way still reads
/// `"count": 1`, not `1.0`.
pub fn variant_to_json(value: &Variant) -> Result<Value, String> {
    Ok(match value.get_type() {
        VariantType::NIL => Value::Null,
        VariantType::BOOL => Value::Bool(value.to::<bool>()),
        VariantType::INT => Value::from(value.to::<i64>()),
        VariantType::FLOAT => {
            let float = value.to::<f64>();
            if float.fract() == 0.0 && float.abs() <= 9_007_199_254_740_991.0 {
                Value::from(float as i64)
            } else {
                Value::Number(
                    Number::from_f64(float)
                        .ok_or_else(|| format!("{float} isn't a JSON number"))?,
                )
            }
        }
        VariantType::STRING | VariantType::STRING_NAME | VariantType::NODE_PATH => {
            Value::String(value.to::<GString>().to_string())
        }
        VariantType::ARRAY => Value::Array(
            value
                .to::<VarArray>()
                .iter_shared()
                .map(|item| variant_to_json(&item))
                .collect::<Result<_, _>>()?,
        ),
        VariantType::PACKED_STRING_ARRAY => Value::Array(
            value
                .to::<PackedStringArray>()
                .as_slice()
                .iter()
                .map(|s| Value::String(s.to_string()))
                .collect(),
        ),
        VariantType::DICTIONARY => {
            let mut object = Map::new();
            for (key, item) in value.to::<VarDictionary>().iter_shared() {
                let key = match key.get_type() {
                    VariantType::STRING | VariantType::STRING_NAME => {
                        key.to::<GString>().to_string()
                    }
                    _ => key.stringify().to_string(),
                };
                object.insert(key, variant_to_json(&item)?);
            }
            Value::Object(object)
        }
        other => return Err(format!("a {other:?} can't be sent as JSON")),
    })
}

/// JSON as a Godot value: objects as Dictionaries, arrays as Arrays,
/// integers as ints.
pub fn json_to_variant(value: &Value) -> Variant {
    match value {
        Value::Null => Variant::nil(),
        Value::Bool(b) => b.to_variant(),
        Value::Number(n) => match n.as_i64() {
            Some(int) => int.to_variant(),
            None => n.as_f64().unwrap_or(f64::NAN).to_variant(),
        },
        Value::String(s) => GString::from(s.as_str()).to_variant(),
        Value::Array(items) => {
            let mut array = VarArray::new();
            for item in items {
                array.push(&json_to_variant(item));
            }
            array.to_variant()
        }
        Value::Object(fields) => {
            let mut dictionary = VarDictionary::new();
            for (key, item) in fields {
                dictionary.set(
                    &GString::from(key.as_str()).to_variant(),
                    &json_to_variant(item),
                );
            }
            dictionary.to_variant()
        }
    }
}

/// A Godot path (`user://pieces`, `res://bundled`) or an OS path, as an OS path.
fn real_path(path: &str) -> PathBuf {
    if path.starts_with("user://") || path.starts_with("res://") {
        PathBuf::from(
            ProjectSettings::singleton()
                .globalize_path(path)
                .to_string(),
        )
    } else {
        PathBuf::from(path)
    }
}

// ---------------------------------------------------------------- RosterLockMachineKey

/// This machine's identity to Roster Lock services: a post-quantum key
/// (Ed25519 + ML-DSA-44; older plain Ed25519 keys still load) that signs
/// requests to the relay (done for you by RosterLockRoom), a matchmaker and
/// a game coordinator. It's for those requests only - a game's own
/// cryptography should use a crypto library.
#[derive(GodotClass)]
#[class(base=RefCounted, init)]
pub struct RosterLockMachineKey {
    private_key: String,
}

#[godot_api]
impl RosterLockMachineKey {
    /// A new key from the OS random number generator.
    #[func]
    fn generate() -> Option<Gd<RosterLockMachineKey>> {
        match roster_lock::generate_private_key() {
            Ok(private_key) => Some(Gd::from_object(RosterLockMachineKey { private_key })),
            Err(error) => {
                godot_error!("RosterLockMachineKey: {error}");
                None
            }
        }
    }

    /// A key saved earlier with private_key(); null if it isn't one.
    #[func]
    fn from_private_key(private_key: GString) -> Option<Gd<RosterLockMachineKey>> {
        let private_key = private_key.to_string();
        roster_lock::core::crypto::public_key_hex(&private_key)
            .ok()
            .map(|_| Gd::from_object(RosterLockMachineKey { private_key }))
    }

    /// The private key, to save and for RosterLockRoom's request.
    #[func]
    fn private_key(&self) -> GString {
        self.private_key.as_str().into()
    }

    /// The public key: how services know this machine.
    #[func]
    fn public_key(&self) -> GString {
        roster_lock::core::crypto::public_key_hex(&self.private_key)
            .unwrap_or_default()
            .as_str()
            .into()
    }

    /// Signs a service request with the key's algorithm over the canonical JSON of
    /// `message` (keys sorted, whole-number floats as integers), as hex -
    /// what the services verify. "" if `message` can't be JSON.
    #[func]
    fn sign_service_request(&self, message: VarDictionary) -> GString {
        let result = variant_to_json(&message.to_variant()).and_then(|message| {
            roster_lock::core::crypto::sign(&self.private_key, &message).map_err(|e| e.to_string())
        });
        match result {
            Ok(signature) => signature.as_str().into(),
            Err(error) => {
                godot_error!("RosterLockMachineKey: {error}");
                GString::new()
            }
        }
    }
}

// ---------------------------------------------------------------- RosterLockPieces

/// A pieces folder. Several running games may share one; rooms may share
/// one RosterLockPieces.
#[derive(GodotClass)]
#[class(base=RefCounted, init)]
pub struct RosterLockPieces {
    store: Option<Arc<Mutex<LocalPieceStore>>>,
    /// The options it was opened with, for RosterLockDownload's own store.
    options: Option<Value>,
}

#[godot_api]
impl RosterLockPieces {
    /// Opens the pieces folder. options: `{"piecesFolder": "user://pieces",
    /// "bundledFolders": [...], "staleClaimSeconds": 30}` (the last two
    /// optional). Returns "" on success, else the error.
    #[func]
    fn open(&mut self, options: VarDictionary) -> GString {
        let result = variant_to_json(&options.to_variant()).and_then(|options| {
            roster_lock::open_piece_store_from_json(&options, real_path)
                .map(|store| (store, options))
                .map_err(|e| e.to_string())
        });
        match result {
            Ok((store, options)) => {
                self.store = Some(Arc::new(Mutex::new(store)));
                self.options = Some(options);
                GString::new()
            }
            Err(error) => GString::from(error.as_str()),
        }
    }

    #[func]
    fn is_open(&self) -> bool {
        self.store.is_some()
    }

    /// Where a piece of the lock already is, without downloading it:
    /// `{folder, origin: "indexed"|"bundled", pieceType, pieceId,
    /// pieceVersions}`, or null if it isn't here. lock: a Dictionary or the
    /// lock file's text.
    #[func]
    fn locate(&self, lock: Variant, piece_type: GString, piece_id: GString) -> Variant {
        match self.with_store(&lock, |store, lock| {
            store.locate(lock, &piece_type.to_string(), &piece_id.to_string())
        }) {
            Some(Some(result)) => json_to_variant(&result),
            _ => Variant::nil(),
        }
    }

    /// Whether a piece of the lock is already here (downloaded or bundled).
    #[func]
    fn is_downloaded(&self, lock: Variant, piece_type: GString, piece_id: GString) -> bool {
        !self.locate(lock, piece_type, piece_id).is_nil()
    }

    /// The files of a present piece belonging to one of its piece type's
    /// assets (by the lock's asset globs), relative to its folder. Empty if
    /// the piece isn't here.
    #[func]
    fn asset_files(
        &self,
        lock: Variant,
        piece_type: GString,
        piece_id: GString,
        asset_name: GString,
    ) -> PackedStringArray {
        let files = self.with_store(&lock, |store, lock| {
            store.asset_files(
                lock,
                &piece_type.to_string(),
                &piece_id.to_string(),
                &asset_name.to_string(),
            )
        });
        let mut array = PackedStringArray::new();
        for file in files.flatten().into_iter().flatten() {
            array.push(&GString::from(file.as_str()));
        }
        array
    }
}

impl RosterLockPieces {
    /// Runs `f` with the open store and the lock as JSON; errors are pushed
    /// to Godot's error log and give None.
    fn with_store<T>(
        &self,
        lock: &Variant,
        f: impl FnOnce(&LocalPieceStore, &Value) -> Result<T, roster_lock::core::Error>,
    ) -> Option<T> {
        let result = (|| {
            let store = self
                .store
                .as_ref()
                .ok_or("the RosterLockPieces isn't open")?;
            let lock = lock_json(lock)?;
            let store = store
                .lock()
                .map_err(|_| "the piece store panicked".to_string())?;
            f(&store, &lock).map_err(|e| e.to_string())
        })();
        result
            .map_err(|error: String| godot_error!("RosterLockPieces: {error}"))
            .ok()
    }
}

/// A lock given as a Dictionary or as its JSON text.
fn lock_json(lock: &Variant) -> Result<Value, String> {
    match lock.get_type() {
        VariantType::STRING => serde_json::from_str(&lock.to::<GString>().to_string())
            .map_err(|e| format!("the lock isn't JSON: {e}")),
        _ => variant_to_json(lock),
    }
}

// ---------------------------------------------------------------- RosterLockRoom

/// Runs one room. Add it to the tree, connect its signals, call start().
/// Exactly one of `completed` or `failed` is emitted, last.
#[derive(GodotClass)]
#[class(base=Node, init)]
pub struct RosterLockRoom {
    room: Option<RoomHandle>,
    base: Base<Node>,
}

#[godot_api]
impl RosterLockRoom {
    /// The room moved on: "user-selection" (after "plugin-check"), "all-selection-for-user-decryption",
    /// "all-decryption-for-user-final", "user-download", "all-download", "ended".
    #[signal]
    fn phase_changed(phase: GString);

    /// A machine's (this one's included) download progress:
    /// `{publicKey, type, pieceType, pieceVersions, progress?, error?}`.
    #[signal]
    fn peer_download(update: VarDictionary);

    /// The room succeeded. download_results is `{pieceType: {pieceId:
    /// {folder, origin, pieceVersions, ...}}}`, folders as OS paths.
    #[signal]
    fn completed(final_selection: VarDictionary, download_results: VarDictionary);

    #[signal]
    fn failed(reason: GString);

    /// Joins the room. request: `{"relayUrl", "roomId", "privateKey",
    /// "playerSelections", "lock", "gameControlled"?}` - lock as a
    /// Dictionary or as the lock file's text. Returns "" if the room
    /// started; problems after that arrive as `failed`.
    #[func]
    fn start(&mut self, request: VarDictionary, pieces: Gd<RosterLockPieces>) -> GString {
        if self.room.is_some() {
            return "this RosterLockRoom is already running a room".into();
        }
        let Some(store) = pieces.bind().store.clone() else {
            return "the RosterLockPieces isn't open".into();
        };
        let request = match variant_to_json(&request.to_variant())
            .and_then(|request| RoomRequest::from_json(&request).map_err(|e| e.to_string()))
        {
            Ok(request) => request,
            Err(error) => return GString::from(error.as_str()),
        };
        let store: Arc<Mutex<dyn PieceStore>> = store;
        self.room = Some(spawn_room(request, default_script_runners(), store));
        self.base_mut().set_process(true);
        GString::new()
    }

    /// Stops a running room; it fails for every machine, and `failed` is
    /// emitted with "cancelled".
    #[func]
    fn cancel(&mut self) {
        if let Some(room) = &self.room {
            room.cancel();
        }
    }

    #[func]
    fn is_running(&self) -> bool {
        self.room.is_some()
    }
}

#[godot_api]
impl INode for RosterLockRoom {
    fn process(&mut self, _delta: f64) {
        let mut events = Vec::new();
        if let Some(room) = &self.room {
            while let Some(event) = room.try_event() {
                let last = event.is_terminal();
                events.push(event);
                if last {
                    break;
                }
            }
        }
        if events.last().is_some_and(RoomEvent::is_terminal) {
            self.room = None;
        }
        for event in events {
            let (signal, args) = match &event {
                RoomEvent::Phase(phase) => (
                    "phase_changed",
                    vec![GString::from(phase.name()).to_variant()],
                ),
                RoomEvent::PeerDownload(update) => ("peer_download", vec![json_to_variant(update)]),
                RoomEvent::Completed {
                    final_selection,
                    download_results,
                } => (
                    "completed",
                    vec![
                        json_to_variant(final_selection),
                        json_to_variant(download_results),
                    ],
                ),
                RoomEvent::Failed(reason) => {
                    ("failed", vec![GString::from(reason.as_str()).to_variant()])
                }
            };
            self.base_mut().emit_signal(signal, &args);
        }
    }

    fn exit_tree(&mut self) {
        // Leaving the tree ends the room, as freeing the node would.
        self.cancel();
    }
}

// ---------------------------------------------------------------- RosterLockDownload

enum DownloadMessage {
    Progress(Value),
    Done(Result<Value, String>),
}

/// Downloads one piece of a lock outside a room - a player fetching a piece
/// from the select screen, so the match doesn't wait for it. Add it to the
/// tree, connect its signals, call start(). Exactly one of `completed` or
/// `failed` is emitted, last.
///
/// It uses its own connection to the pieces folder, so the
/// RosterLockPieces' locate() and asset_files() don't wait on the download,
/// and a room that needs the same piece waits for it, as a second game
/// sharing the folder would. Freeing the node stops the signals, not the
/// download: the piece still lands in the folder.
#[derive(GodotClass)]
#[class(base=Node, init)]
pub struct RosterLockDownload {
    events: Option<mpsc::Receiver<DownloadMessage>>,
    base: Base<Node>,
}

#[godot_api]
impl RosterLockDownload {
    /// `{type, pieceType, pieceVersions, progress?, error?}`, type being
    /// "download-start", "download-progress", "download-validation",
    /// "download-failure" (one source failed; the next is tried) or
    /// "download-finished". At most one "download-progress" per frame.
    #[signal]
    fn progress(update: VarDictionary);

    /// The piece is here: `{folder, origin: "downloaded"|"indexed"|"bundled",
    /// pieceVersions, ...}`, folder as an OS path.
    #[signal]
    fn completed(result: VarDictionary);

    #[signal]
    fn failed(reason: GString);

    /// Starts downloading a piece of the lock (a Dictionary or the lock
    /// file's text) into `pieces`' folder. A piece already there completes
    /// at once. Returns "" if it started; problems after that arrive as
    /// `failed`.
    #[func]
    fn start(
        &mut self,
        lock: Variant,
        piece_type: GString,
        piece_id: GString,
        pieces: Gd<RosterLockPieces>,
    ) -> GString {
        if self.events.is_some() {
            return "this RosterLockDownload is already downloading".into();
        }
        let Some(options) = pieces.bind().options.clone() else {
            return "the RosterLockPieces isn't open".into();
        };
        let lock = match lock_json(&lock) {
            Ok(lock) => lock,
            Err(error) => return GString::from(error.as_str()),
        };
        // Opened here: real_path needs the main thread.
        let mut store = match roster_lock::open_piece_store_from_json(&options, real_path) {
            Ok(store) => store,
            Err(error) => return GString::from(error.to_string().as_str()),
        };
        let (piece_type, piece_id) = (piece_type.to_string(), piece_id.to_string());
        // ensure_pieces takes a final selection; one shared pick is one piece.
        let mut selection = Map::new();
        selection.insert(
            piece_type.clone(),
            serde_json::json!({ "type": "shared", "value": [{ "id": piece_id, "required": {} }] }),
        );
        let selection = Value::Object(selection);
        let (send, events) = mpsc::channel();
        std::thread::spawn(move || {
            let progress = send.clone();
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let mut report = |update: Value| {
                    let _ = progress.send(DownloadMessage::Progress(update));
                };
                store
                    .ensure_pieces(&lock, &selection, &mut report)
                    .map_err(|e| e.to_string())
                    .and_then(|results| {
                        results
                            .get(&piece_type)
                            .and_then(|by_id| by_id.get(&piece_id))
                            .cloned()
                            .ok_or_else(|| "the download gave no result".to_string())
                    })
            }));
            let result = outcome.unwrap_or_else(|_| Err("the download panicked".to_string()));
            let _ = send.send(DownloadMessage::Done(result));
        });
        self.events = Some(events);
        self.base_mut().set_process(true);
        GString::new()
    }

    #[func]
    fn is_running(&self) -> bool {
        self.events.is_some()
    }
}

#[godot_api]
impl INode for RosterLockDownload {
    fn process(&mut self, _delta: f64) {
        let Some(events) = &self.events else {
            return;
        };
        // (signal, argument, is a progress tick)
        let mut signals: Vec<(&str, Variant, bool)> = Vec::new();
        let mut done = false;
        loop {
            match events.try_recv() {
                Ok(DownloadMessage::Progress(update)) => {
                    // Keep only the newest of a run of progress ticks.
                    let tick = update["type"] == "download-progress";
                    if tick && signals.last().is_some_and(|(_, _, last_tick)| *last_tick) {
                        signals.pop();
                    }
                    signals.push(("progress", json_to_variant(&update), tick));
                }
                Ok(DownloadMessage::Done(Ok(result))) => {
                    signals.push(("completed", json_to_variant(&result), false));
                    done = true;
                    break;
                }
                Ok(DownloadMessage::Done(Err(reason))) => {
                    signals.push(("failed", GString::from(reason.as_str()).to_variant(), false));
                    done = true;
                    break;
                }
                Err(mpsc::TryRecvError::Empty) => break,
                Err(mpsc::TryRecvError::Disconnected) => {
                    signals.push(("failed", GString::from("the download stopped").to_variant(), false));
                    done = true;
                    break;
                }
            }
        }
        if done {
            self.events = None;
            self.base_mut().set_process(false);
        }
        for (signal, arg, _) in signals {
            self.base_mut().emit_signal(signal, &[arg]);
        }
    }
}
