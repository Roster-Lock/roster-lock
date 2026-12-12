//! The bundled room client (feature `relay-client`): fetches the room's
//! machines, joins its WebSocket and drives roster-lock-core's Room until the
//! room completes or fails. Jobs run on worker threads, so the loop keeps
//! answering the relay's pings while scripts run or pieces download.
//!
//! A game that runs its own networking uses roster_lock_core::room::Room
//! directly instead.

use roster_lock_core::crypto;
use roster_lock_core::relay;
use roster_lock_core::room::{Job, Room, RoomEvent, RoomSecrets, RoomSetup};
use roster_lock_core::selection::{run_selection, ScriptRunner};
use roster_lock_core::Error;
use serde_json::Value;
use std::net::TcpStream;
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Message, WebSocket};

/// How long one socket read waits before the loop does its other work.
const READ_TIMEOUT: Duration = Duration::from_millis(20);

/// Where pieces come from. The client calls it on a worker thread when the
/// room reaches its download step.
pub trait PieceStore: Send {
    /// Make every piece in `final_selection` present locally at the version
    /// the lock names, reporting progress (RosterLockDownloadUpdates, without
    /// publicKey) through `report`. Returns the DownloadResultsMap.
    fn ensure_pieces(
        &mut self,
        lock: &Value,
        final_selection: &Value,
        report: &mut dyn FnMut(Value),
    ) -> Result<Value, Error>;
}

/// Makes a fresh script runner for each selection job.
pub type ScriptRunners = Arc<dyn Fn() -> Box<dyn ScriptRunner> + Send + Sync>;

/// The script runners this build includes: Lua, with JSON configs.
#[cfg(all(feature = "untrusted-script-lua", feature = "untrusted-config-json"))]
pub fn default_script_runners() -> ScriptRunners {
    use roster_lock_plugins::untrusted::config::json::JsonConfig;
    use roster_lock_plugins::untrusted::script::lua::LuaScriptRunner;
    Arc::new(|| {
        Box::new(LuaScriptRunner {
            config_parsers: vec![Box::new(JsonConfig)],
        })
    })
}

pub struct RoomRequest {
    /// `http(s)://` base URL of the relay.
    pub relay_url: String,
    pub room_id: String,
    /// This machine's Ed25519 private key, hex.
    pub private_key_hex: String,
    /// This machine's players' selections, keyed "0".."playerCount-1".
    pub player_selections: Value,
    pub lock: Value,
    pub game_controlled: Value,
}

#[derive(Debug)]
pub struct RoomResult {
    pub final_selection: Value,
    pub download_results: Value,
}

enum WorkerMessage {
    Progress(Value),
    Selection(u64, Result<Value, Error>),
    Pieces(u64, Result<Value, Error>),
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn random_bytes<const N: usize>() -> Result<[u8; N], Error> {
    let mut bytes = [0u8; N];
    getrandom::getrandom(&mut bytes).map_err(|e| Error::new(format!("no OS randomness: {e}")))?;
    Ok(bytes)
}

fn set_read_timeout(socket: &WebSocket<MaybeTlsStream<TcpStream>>) -> Result<(), Error> {
    let stream: &TcpStream = match socket.get_ref() {
        MaybeTlsStream::Plain(stream) => stream,
        MaybeTlsStream::Rustls(stream) => &stream.sock,
        _ => return Err(Error::new("unsupported WebSocket stream")),
    };
    stream
        .set_read_timeout(Some(READ_TIMEOUT))
        .map_err(|e| Error::new(e.to_string()))
}

/// Joins the room and runs it to the end. `on_event` sees every RoomEvent
/// as it happens (phases, other machines' download progress, ...).
pub fn run_room(
    request: &RoomRequest,
    scripts: ScriptRunners,
    pieces: Arc<Mutex<dyn PieceStore>>,
    mut on_event: impl FnMut(&RoomEvent),
) -> Result<RoomResult, Error> {
    let started = now_ms();
    let query = relay::auth_query(&request.room_id, &request.private_key_hex, started as i64)?;

    let machines_body = ureq::get(&relay::machines_url(
        &request.relay_url,
        &request.room_id,
        &query,
    )?)
    .call()
    .map_err(|e| Error::new(format!("couldn't list the room's machines: {e}")))?
    .body_mut()
    .read_to_string()
    .map_err(|e| Error::new(format!("couldn't read the room's machines: {e}")))?;
    let machines = relay::parse_machines(&machines_body)?;

    let mut room = Room::new(RoomSetup {
        machines,
        own_public_key: crypto::public_key_hex(&request.private_key_hex)?,
        player_selections: request.player_selections.clone(),
        lock: request.lock.clone(),
        game_controlled: request.game_controlled.clone(),
        secrets: RoomSecrets {
            commit_key: random_bytes()?,
            random_seed: random_bytes()?,
            iv: random_bytes()?,
        },
        now_ms: started,
    })?;

    let (mut socket, _) = tungstenite::connect(relay::room_websocket_url(
        &request.relay_url,
        &request.room_id,
        &query,
    )?)
    .map_err(|e| Error::new(format!("couldn't join the room: {e}")))?;
    set_read_timeout(&socket)?;

    let (to_loop, from_workers) = mpsc::channel::<WorkerMessage>();
    loop {
        match socket.read() {
            Ok(Message::Text(text)) => room.handle_frame(text.as_str(), now_ms())?,
            Ok(Message::Close(frame)) => {
                room.socket_closed(frame.as_ref().map(|f| f.reason.as_str()).unwrap_or(""))
            }
            Ok(_) => {}
            Err(tungstenite::Error::Io(error))
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) => {}
            Err(tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed) => {
                room.socket_closed("")
            }
            Err(error) => room.socket_closed(&error.to_string()),
        }

        let now = now_ms();
        while let Ok(message) = from_workers.try_recv() {
            match message {
                WorkerMessage::Progress(update) => room.report_download(update, now),
                WorkerMessage::Selection(id, result) => room.complete_selection(id, result)?,
                WorkerMessage::Pieces(id, result) => room.complete_download(id, result, now)?,
            }
        }
        room.tick(now);

        for job in room.jobs() {
            let to_loop = to_loop.clone();
            match job {
                Job::RunSelection {
                    id,
                    lock,
                    game_controlled,
                    user_inputs,
                } => {
                    let scripts = scripts.clone();
                    std::thread::spawn(move || {
                        let mut runner = scripts();
                        let result =
                            run_selection(&lock, &game_controlled, &user_inputs, runner.as_mut());
                        let _ = to_loop.send(WorkerMessage::Selection(id, result));
                    });
                }
                Job::EnsurePieces {
                    id,
                    lock,
                    final_selection,
                } => {
                    let pieces = pieces.clone();
                    std::thread::spawn(move || {
                        let progress = to_loop.clone();
                        let mut report = |update: Value| {
                            let _ = progress.send(WorkerMessage::Progress(update));
                        };
                        let result = match pieces.lock() {
                            Ok(mut store) => {
                                store.ensure_pieces(&lock, &final_selection, &mut report)
                            }
                            Err(_) => Err(Error::new("the piece store panicked")),
                        };
                        let _ = to_loop.send(WorkerMessage::Pieces(id, result));
                    });
                }
            }
        }

        for frame in room.outgoing() {
            if let Err(error) = socket.send(Message::text(frame.to_text())) {
                room.socket_closed(&error.to_string());
            }
        }

        for event in room.events() {
            on_event(&event);
            match event {
                RoomEvent::Completed {
                    final_selection,
                    download_results,
                } => {
                    let _ = socket.close(None);
                    return Ok(RoomResult {
                        final_selection,
                        download_results,
                    });
                }
                RoomEvent::Failed(reason) => {
                    let _ = socket.close(None);
                    return Err(Error::new(reason));
                }
                _ => {}
            }
        }
    }
}
