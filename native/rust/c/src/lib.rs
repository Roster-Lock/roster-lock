//! The C interface (include/roster_lock.h). Section 9 of
//! docs/v2/rust-sdk.md: opaque handles, JSON strings for anything
//! structured, polling instead of callbacks for room output, `rl_status`
//! returns with the message in `rl_last_error()`.
//!
//! Every function catches panics, so none unwinds into C. Strings the
//! library returns are released with `rl_free`.
//!
//! Pointer contracts (what may be NULL, who owns what, which thread) are
//! documented once, in roster_lock.h, for the C callers who must keep them.
#![allow(clippy::missing_safety_doc)]

// PieceStore: used by the room client and rl_job_run, which a build may leave out.
#[allow(unused_imports)]
use roster_lock::core::pieces::{LocalPieceStore, PieceStore};
use roster_lock::core::room::{Job, Room, RoomEvent, RoomMachine, RoomSecrets, RoomSetup};
use roster_lock::core::{crypto, relay, Error};
use serde_json::{json, Value};
use std::cell::RefCell;
use std::collections::VecDeque;
use std::ffi::{c_char, c_void, CStr, CString};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::Path;
use std::sync::{Arc, Mutex};

/// Bumped on any incompatible change to roster_lock.h.
pub const RL_ABI_VERSION: u32 = 1;

pub type RlStatus = i32;
pub const RL_OK: RlStatus = 0;
pub const RL_ERROR: RlStatus = 1;

// ---------------------------------------------------------------- plumbing

thread_local! {
    static LAST_ERROR: RefCell<Option<CString>> = const { RefCell::new(None) };
}

fn set_error(message: &str) {
    let text = CString::new(message.replace('\0', "\\0")).unwrap_or_default();
    LAST_ERROR.with(|e| *e.borrow_mut() = Some(text));
}

/// Runs `f`, turning errors and panics into RL_ERROR + rl_last_error.
fn status(f: impl FnOnce() -> Result<(), Error>) -> RlStatus {
    match catch_unwind(AssertUnwindSafe(f)) {
        Ok(Ok(())) => RL_OK,
        Ok(Err(error)) => {
            set_error(&error.to_string());
            RL_ERROR
        }
        Err(_) => {
            set_error("roster-lock panicked");
            RL_ERROR
        }
    }
}

/// Runs `f` where there's no status to return; a panic yields `fallback`.
fn guarded<T>(fallback: T, f: impl FnOnce() -> T) -> T {
    catch_unwind(AssertUnwindSafe(f)).unwrap_or(fallback)
}

fn text<'a>(pointer: *const c_char, what: &str) -> Result<&'a str, Error> {
    if pointer.is_null() {
        return Err(Error::new(format!("{what} is NULL")));
    }
    unsafe { CStr::from_ptr(pointer) }
        .to_str()
        .map_err(|_| Error::new(format!("{what} isn't UTF-8")))
}

fn json_arg(pointer: *const c_char, what: &str) -> Result<Value, Error> {
    serde_json::from_str(text(pointer, what)?)
        .map_err(|e| Error::new(format!("{what} isn't JSON: {e}")))
}

fn give(out: *mut *mut c_char, value: String) -> Result<(), Error> {
    if out.is_null() {
        return Err(Error::new("output pointer is NULL"));
    }
    let string = CString::new(value).map_err(|_| Error::new("string holds a NUL"))?;
    unsafe { *out = string.into_raw() };
    Ok(())
}

fn handle<'a, T>(pointer: *mut T, what: &str) -> Result<&'a mut T, Error> {
    unsafe { pointer.as_mut() }.ok_or_else(|| Error::new(format!("{what} is NULL")))
}

fn put<T>(out: *mut *mut T, value: T) -> Result<(), Error> {
    if out.is_null() {
        return Err(Error::new("output pointer is NULL"));
    }
    unsafe { *out = Box::into_raw(Box::new(value)) };
    Ok(())
}

fn random<const N: usize>() -> Result<[u8; N], Error> {
    let mut bytes = [0u8; N];
    getrandom::getrandom(&mut bytes).map_err(|e| Error::new(format!("no OS randomness: {e}")))?;
    Ok(bytes)
}

/// The JSON a room event crosses as.
pub fn event_json(event: &RoomEvent) -> Value {
    match event {
        RoomEvent::Phase(phase) => json!({ "type": "phase", "phase": phase.name() }),
        RoomEvent::PeerDownload(update) => json!({ "type": "peer-download", "update": update }),
        RoomEvent::Completed {
            final_selection,
            download_results,
        } => {
            json!({ "type": "completed", "finalSelection": final_selection, "downloadResults": download_results })
        }
        RoomEvent::Failed(reason) => json!({ "type": "failed", "reason": reason }),
    }
}

// ---------------------------------------------------------------- basics

#[no_mangle]
pub extern "C" fn rl_abi_version() -> u32 {
    RL_ABI_VERSION
}

/// This thread's last error message, or NULL. Valid until the next failing
/// call on this thread; owned by the library.
#[no_mangle]
pub extern "C" fn rl_last_error() -> *const c_char {
    guarded(std::ptr::null(), || {
        LAST_ERROR.with(|e| e.borrow().as_ref().map_or(std::ptr::null(), |s| s.as_ptr()))
    })
}

/// Frees a string the library returned. NULL is fine.
#[no_mangle]
pub unsafe extern "C" fn rl_free(string: *mut c_char) {
    if !string.is_null() {
        guarded((), || drop(unsafe { CString::from_raw(string) }));
    }
}

/// The public key (hex) of an Ed25519 private key (hex).
#[no_mangle]
pub extern "C" fn rl_public_key(
    private_key_hex: *const c_char,
    out_hex: *mut *mut c_char,
) -> RlStatus {
    status(|| {
        give(
            out_hex,
            crypto::public_key_hex(text(private_key_hex, "private_key_hex")?)?,
        )
    })
}

// ---------------------------------------------------------------- relay helpers

/// The signed URLs to reach a room: `{"machinesUrl","websocketUrl"}`. GET
/// the first and pass the body to rl_relay_parse_machines; open a WebSocket
/// on the second without extensions (no permessage-deflate).
#[no_mangle]
pub extern "C" fn rl_relay_urls(
    relay_url: *const c_char,
    room_id: *const c_char,
    private_key_hex: *const c_char,
    now_ms: i64,
    out_json: *mut *mut c_char,
) -> RlStatus {
    status(|| {
        let (relay_url, room_id) = (text(relay_url, "relay_url")?, text(room_id, "room_id")?);
        let query = relay::auth_query(room_id, text(private_key_hex, "private_key_hex")?, now_ms)?;
        give(
            out_json,
            json!({
                "machinesUrl": relay::machines_url(relay_url, room_id, &query)?,
                "websocketUrl": relay::room_websocket_url(relay_url, room_id, &query)?,
            })
            .to_string(),
        )
    })
}

/// The machines response body as `[{"publicKey","playerCount"}]`.
#[no_mangle]
pub extern "C" fn rl_relay_parse_machines(
    body: *const c_char,
    out_json: *mut *mut c_char,
) -> RlStatus {
    status(|| {
        let machines = relay::parse_machines(text(body, "body")?)?;
        let list: Vec<Value> = machines
            .iter()
            .map(|m| json!({ "publicKey": m.public_key, "playerCount": m.player_count }))
            .collect();
        give(out_json, Value::Array(list).to_string())
    })
}

// ---------------------------------------------------------------- pieces

/// A pieces folder (and any bundled folders). Shareable between rooms and
/// threads; several running games may open the same folder.
#[allow(dead_code)] // read by the room client and rl_job_run
pub struct RlPieces {
    store: Arc<Mutex<LocalPieceStore>>,
}

/// options: `{"piecesFolder": "...", "bundledFolders"?: [...],
/// "staleClaimSeconds"?: 30}`. Other fields are ignored, so a room request
/// that carries these can be passed as is.
#[no_mangle]
pub extern "C" fn rl_pieces_open(options_json: *const c_char, out: *mut *mut RlPieces) -> RlStatus {
    status(|| {
        let options = json_arg(options_json, "options_json")?;
        let folder = options["piecesFolder"]
            .as_str()
            .ok_or_else(|| Error::new("options need piecesFolder"))?;
        let bundled: Vec<&Path> = options["bundledFolders"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(Path::new)
            .collect();
        let stale = options["staleClaimSeconds"]
            .as_f64()
            .filter(|s| s.is_finite() && *s > 0.0)
            .map(std::time::Duration::from_secs_f64)
            .unwrap_or(roster_lock::sqlite_index::DEFAULT_STALE_AFTER);
        let store = roster_lock::open_piece_store(Path::new(folder), &bundled, stale)?;
        put(
            out,
            RlPieces {
                store: Arc::new(Mutex::new(store)),
            },
        )
    })
}

/// Rooms still using the pieces keep them alive until they end.
#[no_mangle]
pub unsafe extern "C" fn rl_pieces_free(pieces: *mut RlPieces) {
    if !pieces.is_null() {
        guarded((), || drop(unsafe { Box::from_raw(pieces) }));
    }
}

// ---------------------------------------------------------------- bundled room client

#[cfg(all(
    feature = "relay-client",
    feature = "untrusted-script-lua",
    feature = "untrusted-config-json"
))]
mod client {
    use super::*;
    use roster_lock::relay_client::{default_script_runners, run_room_until, RoomRequest};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc;
    use std::time::Duration;

    /// A room run by the library on its own thread.
    pub struct RlRoomClient {
        events: mpsc::Receiver<Value>,
        cancelled: Arc<AtomicBool>,
    }

    /// request: `{relayUrl, roomId, privateKey, playerSelections, lock,
    /// gameControlled?}`. Returns at once; poll rl_room_client_next_event.
    #[no_mangle]
    pub extern "C" fn rl_room_client_start(
        request_json: *const c_char,
        pieces: *mut RlPieces,
        out: *mut *mut RlRoomClient,
    ) -> RlStatus {
        status(|| {
            let request = json_arg(request_json, "request_json")?;
            let field = |name: &str| {
                request[name]
                    .as_str()
                    .map(str::to_string)
                    .ok_or_else(|| Error::new(format!("request needs {name}")))
            };
            let request = RoomRequest {
                relay_url: field("relayUrl")?,
                room_id: field("roomId")?,
                private_key_hex: field("privateKey")?,
                player_selections: request["playerSelections"].clone(),
                lock: request["lock"].clone(),
                game_controlled: request.get("gameControlled").cloned().unwrap_or(json!({})),
            };
            let store: Arc<Mutex<dyn PieceStore>> = handle(pieces, "pieces")?.store.clone();
            let (send, events) = mpsc::channel();
            let cancelled = Arc::new(AtomicBool::new(false));
            let stop = cancelled.clone();
            std::thread::spawn(move || {
                let mut ended = false;
                let outcome = catch_unwind(AssertUnwindSafe(|| {
                    run_room_until(
                        &request,
                        default_script_runners(),
                        store,
                        |event| {
                            ended |=
                                matches!(event, RoomEvent::Completed { .. } | RoomEvent::Failed(_));
                            let _ = send.send(event_json(event));
                        },
                        &stop,
                    )
                }));
                // Failures before the room started (unreachable relay, bad
                // input) and cancellation still end with a "failed" event.
                if !ended {
                    let reason = match outcome {
                        Ok(Err(error)) => error.to_string(),
                        Ok(Ok(_)) => "the room ended without a result".into(),
                        Err(_) => "roster-lock panicked".into(),
                    };
                    let _ = send.send(json!({ "type": "failed", "reason": reason }));
                }
            });
            put(out, RlRoomClient { events, cancelled })
        })
    }

    /// The next room event as JSON, waiting up to `timeout_ms` (0: don't
    /// wait). False when there's none yet, or after the last one. The last
    /// event is always "completed" or "failed".
    #[no_mangle]
    pub extern "C" fn rl_room_client_next_event(
        client: *mut RlRoomClient,
        timeout_ms: u32,
        out_json: *mut *mut c_char,
    ) -> bool {
        guarded(false, || {
            let Ok(client) = handle(client, "client") else {
                return false;
            };
            let event = if timeout_ms == 0 {
                client.events.try_recv().ok()
            } else {
                client
                    .events
                    .recv_timeout(Duration::from_millis(timeout_ms as u64))
                    .ok()
            };
            event.is_some_and(|event| give(out_json, event.to_string()).is_ok())
        })
    }

    /// Stops the room if it's still running (it fails for every machine)
    /// and frees the client.
    #[no_mangle]
    pub unsafe extern "C" fn rl_room_client_free(client: *mut RlRoomClient) {
        if !client.is_null() {
            guarded((), || {
                let client = unsafe { Box::from_raw(client) };
                client.cancelled.store(true, Ordering::SeqCst);
            });
        }
    }
}
#[cfg(all(
    feature = "relay-client",
    feature = "untrusted-script-lua",
    feature = "untrusted-config-json"
))]
pub use client::*;

// ---------------------------------------------------------------- external I/O

/// A room whose networking the game does: frames in and out, jobs out.
/// Belongs to one thread at a time.
pub struct RlRoom {
    room: Room,
    outgoing: VecDeque<String>,
    events: VecDeque<Value>,
    jobs: VecDeque<Job>,
}

impl RlRoom {
    fn drain(&mut self) {
        self.outgoing
            .extend(self.room.outgoing().iter().map(|f| f.to_text()));
        self.events
            .extend(self.room.events().iter().map(event_json));
        self.jobs.extend(self.room.jobs());
    }
}

/// setup: `{machines: [{publicKey, playerCount}], ownPublicKey,
/// playerSelections, lock, gameControlled?}`. The room's secrets come from
/// the OS random number generator.
#[no_mangle]
pub extern "C" fn rl_room_new(
    setup_json: *const c_char,
    now_ms: u64,
    out: *mut *mut RlRoom,
) -> RlStatus {
    status(|| {
        let setup = json_arg(setup_json, "setup_json")?;
        let machines = setup["machines"]
            .as_array()
            .ok_or_else(|| Error::new("setup needs machines"))?
            .iter()
            .map(|m| {
                Ok(RoomMachine {
                    public_key: m["publicKey"]
                        .as_str()
                        .ok_or_else(|| Error::new("a machine needs publicKey"))?
                        .to_string(),
                    player_count: m["playerCount"]
                        .as_u64()
                        .ok_or_else(|| Error::new("a machine needs playerCount"))?
                        as usize,
                })
            })
            .collect::<Result<Vec<_>, Error>>()?;
        let room = Room::new(RoomSetup {
            machines,
            own_public_key: setup["ownPublicKey"]
                .as_str()
                .ok_or_else(|| Error::new("setup needs ownPublicKey"))?
                .to_string(),
            player_selections: setup["playerSelections"].clone(),
            lock: setup["lock"].clone(),
            game_controlled: setup.get("gameControlled").cloned().unwrap_or(json!({})),
            secrets: RoomSecrets {
                commit_key: random()?,
                random_seed: random()?,
                iv: random()?,
            },
            now_ms,
        })?;
        let mut room = RlRoom {
            room,
            outgoing: VecDeque::new(),
            events: VecDeque::new(),
            jobs: VecDeque::new(),
        };
        room.drain();
        put(out, room)
    })
}

/// A text frame the relay sent. RL_ERROR means the game misused the room
/// (for example a frame that isn't JSON); room failures are events.
#[no_mangle]
pub extern "C" fn rl_room_handle_frame(
    room: *mut RlRoom,
    frame: *const c_char,
    now_ms: u64,
) -> RlStatus {
    status(|| {
        let room = handle(room, "room")?;
        let result = room.room.handle_frame(text(frame, "frame")?, now_ms);
        room.drain();
        result
    })
}

/// The WebSocket closed (reason may be NULL).
#[no_mangle]
pub extern "C" fn rl_room_socket_closed(room: *mut RlRoom, reason: *const c_char) {
    guarded((), || {
        if let Ok(room) = handle(room, "room") {
            room.room
                .socket_closed(text(reason, "reason").unwrap_or(""));
            room.drain();
        }
    })
}

/// Call every frame: timeouts and throttled progress.
#[no_mangle]
pub extern "C" fn rl_room_tick(room: *mut RlRoom, now_ms: u64) {
    guarded((), || {
        if let Ok(room) = handle(room, "room") {
            room.room.tick(now_ms);
            room.drain();
        }
    })
}

/// The next text frame to send to the relay. False when there's none.
#[no_mangle]
pub extern "C" fn rl_room_next_outgoing(room: *mut RlRoom, out_text: *mut *mut c_char) -> bool {
    guarded(false, || {
        let Ok(room) = handle(room, "room") else {
            return false;
        };
        room.outgoing
            .pop_front()
            .is_some_and(|frame| give(out_text, frame).is_ok())
    })
}

/// The next room event, as rl_room_client_next_event's.
#[no_mangle]
pub extern "C" fn rl_room_next_event(room: *mut RlRoom, out_json: *mut *mut c_char) -> bool {
    guarded(false, || {
        let Ok(room) = handle(room, "room") else {
            return false;
        };
        room.events
            .pop_front()
            .is_some_and(|event| give(out_json, event.to_string()).is_ok())
    })
}

/// Slow work the room hands out. Run it with rl_job_run, on any thread.
pub struct RlJob {
    job: Job,
}

/// A finished job, for rl_room_complete_job.
pub struct RlJobResult {
    id: u64,
    selection: bool,
    result: Result<Value, Error>,
}

/// The next job, or false. The game owns it: run it, or rl_job_free it.
#[no_mangle]
pub extern "C" fn rl_room_next_job(room: *mut RlRoom, out_job: *mut *mut RlJob) -> bool {
    guarded(false, || {
        let Ok(room) = handle(room, "room") else {
            return false;
        };
        room.jobs
            .pop_front()
            .is_some_and(|job| put(out_job, RlJob { job }).is_ok())
    })
}

/// A download progress update from a running "ensure-pieces" job (what
/// rl_job_run's progress callback received).
#[no_mangle]
pub extern "C" fn rl_room_report_download(
    room: *mut RlRoom,
    update_json: *const c_char,
    now_ms: u64,
) -> RlStatus {
    status(|| {
        let room = handle(room, "room")?;
        room.room
            .report_download(json_arg(update_json, "update_json")?, now_ms);
        room.drain();
        Ok(())
    })
}

/// Hands a job's result back to its room. Takes ownership of `result`.
#[no_mangle]
pub unsafe extern "C" fn rl_room_complete_job(
    room: *mut RlRoom,
    result: *mut RlJobResult,
    now_ms: u64,
) -> RlStatus {
    status(|| {
        if result.is_null() {
            return Err(Error::new("result is NULL"));
        }
        let result = unsafe { Box::from_raw(result) };
        let room = handle(room, "room")?;
        let outcome = if result.selection {
            room.room.complete_selection(result.id, result.result)
        } else {
            room.room
                .complete_download(result.id, result.result, now_ms)
        };
        room.drain();
        outcome
    })
}

#[no_mangle]
pub unsafe extern "C" fn rl_room_free(room: *mut RlRoom) {
    if !room.is_null() {
        guarded((), || drop(unsafe { Box::from_raw(room) }));
    }
}

/// "run-selection" or "ensure-pieces". Owned by the library.
#[no_mangle]
pub unsafe extern "C" fn rl_job_kind(job: *const RlJob) -> *const c_char {
    match unsafe { job.as_ref() } {
        Some(RlJob {
            job: Job::RunSelection { .. },
        }) => c"run-selection".as_ptr(),
        Some(RlJob {
            job: Job::EnsurePieces { .. },
        }) => c"ensure-pieces".as_ptr(),
        None => std::ptr::null(),
    }
}

/// Called with each download update while an "ensure-pieces" job runs, on
/// the job's thread.
pub type RlProgressFn =
    Option<unsafe extern "C" fn(user_data: *mut c_void, update_json: *const c_char)>;

/// Runs a job to the end on this thread (blocking) and returns its result
/// for rl_room_complete_job. Takes ownership of `job`. `pieces` is needed
/// for "ensure-pieces" jobs; `progress` may be NULL. Never returns NULL
/// unless `job` is NULL; a failure travels in the result.
#[cfg(all(feature = "untrusted-script-lua", feature = "untrusted-config-json"))]
#[no_mangle]
pub unsafe extern "C" fn rl_job_run(
    job: *mut RlJob,
    pieces: *mut RlPieces,
    progress: RlProgressFn,
    user_data: *mut c_void,
) -> *mut RlJobResult {
    if job.is_null() {
        set_error("job is NULL");
        return std::ptr::null_mut();
    }
    let job = unsafe { Box::from_raw(job) }.job;
    let (id, selection) = (job.id(), matches!(job, Job::RunSelection { .. }));
    let user_data = user_data as usize; // crosses into the closure; used on this thread only
    let result = catch_unwind(AssertUnwindSafe(|| match job {
        Job::RunSelection {
            lock,
            game_controlled,
            user_inputs,
            ..
        } => {
            let mut runner = (roster_lock::default_script_runners())();
            roster_lock::core::selection::run_selection(
                &lock,
                &game_controlled,
                &user_inputs,
                runner.as_mut(),
            )
        }
        Job::EnsurePieces {
            lock,
            final_selection,
            ..
        } => {
            let store = handle(pieces, "pieces")?.store.clone();
            let mut report = |update: Value| {
                if let Some(progress) = progress {
                    if let Ok(text) = CString::new(update.to_string()) {
                        unsafe { progress(user_data as *mut c_void, text.as_ptr()) };
                    }
                }
            };
            let mut store = store
                .lock()
                .map_err(|_| Error::new("the piece store panicked"))?;
            store.ensure_pieces(&lock, &final_selection, &mut report)
        }
    }))
    .unwrap_or_else(|_| Err(Error::new("roster-lock panicked")));
    Box::into_raw(Box::new(RlJobResult {
        id,
        selection,
        result,
    }))
}

#[no_mangle]
pub unsafe extern "C" fn rl_job_free(job: *mut RlJob) {
    if !job.is_null() {
        guarded((), || drop(unsafe { Box::from_raw(job) }));
    }
}

/// For a result the game won't hand back (its room is gone).
#[no_mangle]
pub unsafe extern "C" fn rl_job_result_free(result: *mut RlJobResult) {
    if !result.is_null() {
        guarded((), || drop(unsafe { Box::from_raw(result) }));
    }
}
