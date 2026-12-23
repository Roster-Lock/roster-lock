//! A machine's side of a relay room (room protocol sections 4-6), with no
//! I/O: feed it the relay's frames and the time, and it hands back frames to
//! send, events for the game, and jobs - the slow work (running selection
//! scripts, fetching pieces) - for the caller to run wherever suits it. It
//! keeps answering pings while a job runs, as long as frames keep coming in.

use crate::bridge::Frame;
use crate::crypto;
use crate::selection::check_user_selection;
use crate::Error;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet, VecDeque};

/// The relay fails a room after 5s of silence from a machine; the machine
/// gives up after 30s of silence from the relay.
pub const HEARTBEAT_TIMEOUT_MS: u64 = 30_000;
/// The least time between two `download-progress` ticks for one piece (the
/// relay drops ticks closer than 200ms).
pub const DOWNLOAD_PROGRESS_THROTTLE_MS: u64 = 250;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoomMachine {
    pub public_key: String,
    pub player_count: usize,
}

/// The secrets this machine commits with. The caller generates them from a
/// cryptographic RNG; they're inputs so this module stays free of I/O.
pub struct RoomSecrets {
    pub commit_key: [u8; 32],
    pub random_seed: [u8; 16],
    pub iv: [u8; 12],
}

pub struct RoomSetup {
    /// Every machine in the room, as the matchmaker/relay lists them.
    pub machines: Vec<RoomMachine>,
    pub own_public_key: String,
    /// This machine's players' selections, keyed "0".."playerCount-1".
    pub player_selections: Value,
    /// The lock config.
    pub lock: Value,
    /// The game's own picks for game-controlled piece types.
    pub game_controlled: Value,
    pub secrets: RoomSecrets,
    pub now_ms: u64,
}

/// Where the room is, named as in the protocol.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    UserSelection,
    AllSelectionForUserDecryption,
    AllDecryptionForUserFinal,
    UserDownload,
    AllDownload,
    Ended,
}

impl Phase {
    pub fn name(self) -> &'static str {
        match self {
            Phase::UserSelection => "user-selection",
            Phase::AllSelectionForUserDecryption => "all-selection-for-user-decryption",
            Phase::AllDecryptionForUserFinal => "all-decryption-for-user-final",
            Phase::UserDownload => "user-download",
            Phase::AllDownload => "all-download",
            Phase::Ended => "ended",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum RoomEvent {
    Phase(Phase),
    /// Another machine's (or this one's, echoed) download progress.
    PeerDownload(Value),
    /// The room succeeded.
    Completed {
        final_selection: Value,
        download_results: Value,
    },
    /// The room failed; nothing more will happen.
    Failed(String),
}

impl RoomEvent {
    /// The event as JSON, as the C interface and engine wrappers hand it on:
    /// `{"type":"phase","phase":...}`, `{"type":"peer-download","update":...}`,
    /// `{"type":"completed","finalSelection":...,"downloadResults":...}` or
    /// `{"type":"failed","reason":...}`.
    pub fn to_json(&self) -> Value {
        match self {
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

    /// Whether this is the room's last event.
    pub fn is_terminal(&self) -> bool {
        matches!(self, RoomEvent::Completed { .. } | RoomEvent::Failed(_))
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Job {
    /// Run `selection::run_selection(lock, game_controlled, user_inputs)`.
    RunSelection {
        id: u64,
        lock: Value,
        game_controlled: Value,
        user_inputs: Value,
    },
    /// Make every piece in `final_selection` present locally, reporting
    /// progress with `Room::report_download`; the result is the
    /// DownloadResultsMap.
    EnsurePieces {
        id: u64,
        lock: Value,
        final_selection: Value,
    },
}

impl Job {
    pub fn id(&self) -> u64 {
        match self {
            Job::RunSelection { id, .. } | Job::EnsurePieces { id, .. } => *id,
        }
    }
}

enum State {
    PluginCheck,
    UserSelection,
    AllSelection,
    AllDecryption {
        encrypted: Map<String, Value>,
    },
    /// Waiting for the RunSelection job, which answers `request_id`.
    Selecting {
        request_id: String,
        job_id: u64,
    },
    UserDownload {
        final_selection: Value,
    },
    /// Waiting for the EnsurePieces job, which answers `request_id`.
    Downloading {
        request_id: String,
        job_id: u64,
        final_selection: Value,
    },
    AllDownload {
        final_selection: Value,
        download_results: Value,
    },
    Ended,
}

pub struct Room {
    machines: Vec<RoomMachine>,
    lock: Value,
    game_controlled: Value,
    commit: String,
    commit_key_hex: String,
    state: State,
    last_heard_ms: u64,
    next_job_id: u64,
    outgoing: VecDeque<Frame>,
    events: VecDeque<RoomEvent>,
    jobs: VecDeque<Job>,
    // download-progress throttling: last tick sent per piece, and the newest
    // tick waiting for its turn.
    progress_sent_ms: HashMap<String, u64>,
    progress_pending: HashMap<String, Value>,
}

/// Local player indexes must be exactly "0".."n-1".
fn check_player_indexes(selections: &Map<String, Value>) -> Result<(), Error> {
    let expected: HashSet<String> = (0..selections.len()).map(|i| i.to_string()).collect();
    if selections.keys().all(|k| expected.contains(k)) {
        Ok(())
    } else {
        Err(Error::new("Invalid Player Indexes"))
    }
}

fn download_piece_key(update: &Value) -> Option<String> {
    let piece_type = update["pieceType"].as_str()?;
    let versions = &update["pieceVersions"];
    Some(format!(
        "{piece_type}:{}:{}",
        versions["logic"].as_str().unwrap_or_default(),
        versions["media"].as_str().unwrap_or_default()
    ))
}

/// A relayed download-progress update, as the protocol defines it.
fn valid_peer_update(update: &Value) -> bool {
    let Some(object) = update.as_object() else {
        return false;
    };
    if !object.get("publicKey").is_some_and(Value::is_string) {
        return false;
    }
    let piece = || {
        object.get("pieceType").is_some_and(Value::is_string)
            && object
                .get("pieceVersions")
                .is_some_and(|v| v["logic"].is_string() && v["media"].is_string())
    };
    match object.get("type").and_then(Value::as_str) {
        Some("download-start" | "download-validation" | "download-finished") => piece(),
        Some("download-progress") => {
            piece() && object.get("progress").is_some_and(Value::is_number)
        }
        Some("download-failure") => piece() && object.get("error").is_some_and(Value::is_string),
        Some("download-all-complete") => true,
        Some("download-full-fail") => object.get("error").is_some_and(Value::is_string),
        _ => false,
    }
}

impl Room {
    pub fn new(setup: RoomSetup) -> Result<Room, Error> {
        let selections = setup
            .player_selections
            .as_object()
            .ok_or_else(|| Error::new("player selections must be an object"))?;
        check_player_indexes(selections)?;
        let own = setup
            .machines
            .iter()
            .find(|m| m.public_key == setup.own_public_key)
            .ok_or_else(|| Error::new("this machine isn't in the room"))?;
        if own.player_count != selections.len() {
            return Err(Error::new("Player Count Mismatch"));
        }
        for selection in selections.values() {
            check_user_selection(selection)?;
        }
        let commit_key_hex = hex::encode(setup.secrets.commit_key);
        let payload = json!({
            "selections": setup.player_selections,
            "randomSeed": hex::encode(setup.secrets.random_seed),
        });
        let commit = crypto::encrypt_json(&commit_key_hex, &payload, setup.secrets.iv)?;
        Ok(Room {
            machines: setup.machines,
            lock: setup.lock,
            game_controlled: setup.game_controlled,
            commit,
            commit_key_hex,
            state: State::PluginCheck,
            last_heard_ms: setup.now_ms,
            next_job_id: 1,
            outgoing: VecDeque::new(),
            events: VecDeque::new(),
            jobs: VecDeque::new(),
            progress_sent_ms: HashMap::new(),
            progress_pending: HashMap::new(),
        })
    }

    pub fn is_finished(&self) -> bool {
        matches!(self.state, State::Ended)
    }

    /// Frames to send to the relay, oldest first (`Frame::to_text` for the
    /// WebSocket).
    pub fn outgoing(&mut self) -> Vec<Frame> {
        self.outgoing.drain(..).collect()
    }

    pub fn events(&mut self) -> Vec<RoomEvent> {
        self.events.drain(..).collect()
    }

    pub fn jobs(&mut self) -> Vec<Job> {
        self.jobs.drain(..).collect()
    }

    // ------------------------------------------------------------ frames

    fn send(&mut self, frame: Frame) {
        self.outgoing.push_back(frame);
    }

    fn respond(&mut self, id: &str, result: Result<Value, Error>) {
        self.send(match result {
            Ok(value) => Frame::result(id, value),
            Err(error) => Frame::error(id, error.to_string()),
        });
    }

    fn set_state(&mut self, state: State, phase: Option<Phase>) {
        self.state = state;
        if let Some(phase) = phase {
            self.events.push_back(RoomEvent::Phase(phase));
        }
    }

    fn fail(&mut self, reason: impl Into<String>) {
        if self.is_finished() {
            return;
        }
        let reason = reason.into();
        self.set_state(State::Ended, Some(Phase::Ended));
        self.events.push_back(RoomEvent::Failed(reason));
    }

    /// A text frame from the relay. Errors are the caller's (a frame that
    /// isn't a protocol message, or a finished room); protocol failures
    /// arrive as events instead.
    pub fn handle_frame(&mut self, text: &str, now_ms: u64) -> Result<(), Error> {
        if self.is_finished() {
            return Err(Error::new("the room has finished"));
        }
        let frame = Frame::parse(text)?;
        self.last_heard_ms = now_ms;
        match frame {
            Frame::Request { id, path, value } => self.handle_request(&id, &path, &value),
            Frame::Event { path, value } => self.handle_event(&path, &value),
            // The machine never sends requests, so there's nothing to match.
            Frame::Response { .. } => {}
        }
        Ok(())
    }

    fn handle_request(&mut self, id: &str, path: &str, value: &Value) {
        let result = match path {
            "ping" => Ok(json!("pong")),
            "plugin-check" => self.plugin_check(),
            "user-selection" => self.user_selection(),
            "all-selection-for-user-decryption" => self.reveal(value),
            "all-decryption-for-user-final" => match self.decrypt_all(id, value) {
                Ok(()) => return, // answered when the RunSelection job completes
                Err(error) => Err(error),
            },
            "user-download" => match self.start_download(id) {
                Ok(()) => return, // answered when the EnsurePieces job completes
                Err(error) => Err(error),
            },
            other => Err(Error::new(format!("no request listener at {other}"))),
        };
        self.respond(id, result);
    }

    /// The room's first step (room-protocol-v1.md section 5.0). Native
    /// clients build their runners in, so there's no plugin manifest to
    /// compare against the room's pinned commit: always "ok".
    fn plugin_check(&mut self) -> Result<Value, Error> {
        if !matches!(self.state, State::PluginCheck) {
            return Err(Error::new("Invalid State"));
        }
        self.set_state(State::UserSelection, Some(Phase::UserSelection));
        Ok(json!("ok"))
    }

    /// A relay may skip plugin-check (section 5.0) and start here.
    fn user_selection(&mut self) -> Result<Value, Error> {
        if !matches!(self.state, State::PluginCheck | State::UserSelection) {
            return Err(Error::new("Invalid State"));
        }
        self.set_state(
            State::AllSelection,
            Some(Phase::AllSelectionForUserDecryption),
        );
        Ok(json!(self.commit))
    }

    /// The relay's map of every machine's value, checked to hold exactly the
    /// room's machines.
    fn machine_map(&self, value: &Value, invalid: &str) -> Result<Map<String, Value>, Error> {
        let map = value
            .as_object()
            .filter(|m| m.values().all(Value::is_string))
            .ok_or_else(|| Error::new(invalid))?;
        if map.len() != self.machines.len() {
            return Err(Error::new("Invalid Machine Count"));
        }
        Ok(map.clone())
    }

    fn reveal(&mut self, value: &Value) -> Result<Value, Error> {
        if !matches!(self.state, State::AllSelection) {
            return Err(Error::new("Invalid State"));
        }
        let encrypted = self.machine_map(value, "Invalid Selections")?;
        for machine in &self.machines {
            if encrypted
                .get(&machine.public_key)
                .and_then(Value::as_str)
                .is_none_or(|s| s.is_empty())
            {
                return Err(Error::new("Missing Machine Selections"));
            }
        }
        self.set_state(
            State::AllDecryption { encrypted },
            Some(Phase::AllDecryptionForUserFinal),
        );
        Ok(json!(self.commit_key_hex))
    }

    fn decrypt_all(&mut self, request_id: &str, value: &Value) -> Result<(), Error> {
        let State::AllDecryption { encrypted } = &self.state else {
            return Err(Error::new("Invalid State"));
        };
        let keys = self.machine_map(value, "Invalid Decryption Keys")?;
        let mut user_inputs = Map::new();
        for machine in &self.machines {
            let commit = encrypted
                .get(&machine.public_key)
                .and_then(Value::as_str)
                .ok_or_else(|| Error::new("Missing Encrypted Selections"))?;
            let key = keys
                .get(&machine.public_key)
                .and_then(Value::as_str)
                .filter(|k| !k.is_empty())
                .ok_or_else(|| Error::new("Missing Decryption Key"))?;
            let payload = crypto::decrypt_json(key, commit)?;
            let invalid = || Error::new("Invalid Selections");
            let selections = payload["selections"].as_object().ok_or_else(invalid)?;
            let random_seed = payload["randomSeed"].as_str().ok_or_else(invalid)?;
            for selection in selections.values() {
                check_user_selection(selection).map_err(|_| invalid())?;
            }
            if selections.len() != machine.player_count {
                return Err(Error::new("Player Count Mismatch"));
            }
            check_player_indexes(selections)?;
            for (index, selection) in selections {
                user_inputs.insert(
                    format!("{}:{index}", machine.public_key),
                    json!({ "userSelection": selection, "randomSeed": random_seed }),
                );
            }
        }
        let job_id = self.next_job_id;
        self.next_job_id += 1;
        self.jobs.push_back(Job::RunSelection {
            id: job_id,
            lock: self.lock.clone(),
            game_controlled: self.game_controlled.clone(),
            user_inputs: Value::Object(user_inputs),
        });
        self.set_state(
            State::Selecting {
                request_id: request_id.to_string(),
                job_id,
            },
            None,
        );
        Ok(())
    }

    fn start_download(&mut self, request_id: &str) -> Result<(), Error> {
        let State::UserDownload { final_selection } = &self.state else {
            return Err(Error::new("Invalid State"));
        };
        let final_selection = final_selection.clone();
        let job_id = self.next_job_id;
        self.next_job_id += 1;
        self.jobs.push_back(Job::EnsurePieces {
            id: job_id,
            lock: self.lock.clone(),
            final_selection: final_selection.clone(),
        });
        self.set_state(
            State::Downloading {
                request_id: request_id.to_string(),
                job_id,
                final_selection,
            },
            None,
        );
        Ok(())
    }

    fn handle_event(&mut self, path: &str, value: &Value) {
        match path {
            "error" => {
                let reason = value
                    .as_str()
                    .map(str::to_string)
                    .unwrap_or_else(|| value.to_string());
                self.fail(reason);
            }
            "download-progress" => {
                let in_room = value["publicKey"]
                    .as_str()
                    .is_some_and(|pk| self.machines.iter().any(|m| m.public_key == pk));
                // Malformed or foreign updates are dropped; they're display-only.
                if valid_peer_update(value) && in_room {
                    self.events
                        .push_back(RoomEvent::PeerDownload(value.clone()));
                }
            }
            "all-download" => {
                if let State::AllDownload {
                    final_selection,
                    download_results,
                } = &self.state
                {
                    let completed = RoomEvent::Completed {
                        final_selection: final_selection.clone(),
                        download_results: download_results.clone(),
                    };
                    self.set_state(State::Ended, Some(Phase::Ended));
                    self.events.push_back(completed);
                }
            }
            _ => {}
        }
    }

    /// The relay closed the socket (or it dropped). Before the room has
    /// completed that's a failure - the relay closes every socket with the
    /// reason when it fails a room - and after, it's the expected goodbye.
    pub fn socket_closed(&mut self, reason: &str) {
        let reason = if reason.is_empty() {
            "Room websocket closed unexpectedly"
        } else {
            reason
        };
        self.fail(reason);
    }

    // ------------------------------------------------------------ jobs

    /// A RunSelection job's result: the FinalSelection, or why selection failed.
    pub fn complete_selection(
        &mut self,
        job_id: u64,
        result: Result<Value, Error>,
    ) -> Result<(), Error> {
        if matches!(self.state, State::Ended) {
            // The room ended (failed, or the socket closed) while the job
            // ran; its result has nowhere to go.
            return Ok(());
        }
        let State::Selecting {
            request_id,
            job_id: expected,
        } = &self.state
        else {
            return Err(Error::new("no selection job is running"));
        };
        if *expected != job_id {
            return Err(Error::new("that isn't the running selection job"));
        }
        let request_id = request_id.clone();
        match result {
            Ok(final_selection) => {
                self.set_state(
                    State::UserDownload {
                        final_selection: final_selection.clone(),
                    },
                    Some(Phase::UserDownload),
                );
                self.respond(&request_id, Ok(final_selection));
            }
            Err(error) => self.respond(&request_id, Err(error)),
        }
        Ok(())
    }

    /// An EnsurePieces job's result: the DownloadResultsMap, or why it failed.
    pub fn complete_download(
        &mut self,
        job_id: u64,
        result: Result<Value, Error>,
        now_ms: u64,
    ) -> Result<(), Error> {
        if matches!(self.state, State::Ended) {
            // The room ended (failed, or the socket closed) while the job
            // ran; its result has nowhere to go.
            return Ok(());
        }
        let State::Downloading {
            request_id,
            job_id: expected,
            final_selection,
        } = &self.state
        else {
            return Err(Error::new("no download job is running"));
        };
        if *expected != job_id {
            return Err(Error::new("that isn't the running download job"));
        }
        let (request_id, final_selection) = (request_id.clone(), final_selection.clone());
        self.flush_progress(now_ms, true);
        match result {
            Ok(download_results) => {
                self.report_download(json!({ "type": "download-all-complete" }), now_ms);
                self.set_state(
                    State::AllDownload {
                        final_selection,
                        download_results,
                    },
                    Some(Phase::AllDownload),
                );
                self.respond(&request_id, Ok(json!("ok")));
            }
            Err(error) => {
                self.report_download(
                    json!({ "type": "download-full-fail", "error": error.to_string() }),
                    now_ms,
                );
                self.respond(&request_id, Err(error));
            }
        }
        Ok(())
    }

    /// This machine's own download progress (a RosterLockDownloadUpdate,
    /// without publicKey - the relay adds it). `download-progress` ticks are
    /// throttled per piece; state changes go out at once, after flushing that
    /// piece's pending tick so they can't be overtaken.
    pub fn report_download(&mut self, update: Value, now_ms: u64) {
        if self.is_finished() {
            return;
        }
        let key = download_piece_key(&update);
        match (update["type"].as_str(), key) {
            (Some("download-progress"), Some(key)) => {
                let due = self
                    .progress_sent_ms
                    .get(&key)
                    .is_none_or(|sent| now_ms >= sent + DOWNLOAD_PROGRESS_THROTTLE_MS);
                if due {
                    self.progress_pending.remove(&key);
                    self.progress_sent_ms.insert(key, now_ms);
                    self.send(Frame::event("download-progress", update));
                } else {
                    self.progress_pending.insert(key, update);
                }
            }
            (_, Some(key)) => {
                if let Some(pending) = self.progress_pending.remove(&key) {
                    self.send(Frame::event("download-progress", pending));
                }
                self.send(Frame::event("download-progress", update));
            }
            (_, None) => {
                self.flush_progress(now_ms, true);
                self.send(Frame::event("download-progress", update));
            }
        }
    }

    fn flush_progress(&mut self, now_ms: u64, all: bool) {
        let due: Vec<String> = self
            .progress_pending
            .keys()
            .filter(|key| {
                all || self
                    .progress_sent_ms
                    .get(*key)
                    .is_none_or(|sent| now_ms >= sent + DOWNLOAD_PROGRESS_THROTTLE_MS)
            })
            .cloned()
            .collect();
        let mut due = due;
        due.sort();
        for key in due {
            if let Some(update) = self.progress_pending.remove(&key) {
                self.progress_sent_ms.insert(key, now_ms);
                self.send(Frame::event("download-progress", update));
            }
        }
    }

    // ------------------------------------------------------------ time

    /// Call regularly (every frame is fine): sends throttled progress that's
    /// due, and fails the room after HEARTBEAT_TIMEOUT_MS without a frame.
    pub fn tick(&mut self, now_ms: u64) {
        if self.is_finished() {
            return;
        }
        self.flush_progress(now_ms, false);
        if now_ms.saturating_sub(self.last_heard_ms) > HEARTBEAT_TIMEOUT_MS {
            self.send(Frame::event("error", json!("Heartbeat Timeout")));
            self.fail("Heartbeat Timeout");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn room() -> Room {
        Room::new(RoomSetup {
            machines: vec![RoomMachine {
                public_key: "a".into(),
                player_count: 1,
            }],
            own_public_key: "a".into(),
            player_selections: json!({ "0": {} }),
            lock: json!({}),
            game_controlled: json!({}),
            secrets: RoomSecrets {
                commit_key: [1; 32],
                random_seed: [2; 16],
                iv: [3; 12],
            },
            now_ms: 0,
        })
        .unwrap()
    }

    fn progress(value: f64) -> Value {
        json!({ "type": "download-progress", "pieceType": "stage", "pieceVersions": { "logic": "l", "media": "m" }, "progress": value })
    }

    fn sent_progress(room: &mut Room) -> Vec<Value> {
        room.outgoing()
            .into_iter()
            .map(|frame| match frame {
                Frame::Event { value, .. } => value,
                other => panic!("expected an event, got {other:?}"),
            })
            .collect()
    }

    #[test]
    fn throttles_progress_ticks_per_piece_keeping_the_latest() {
        let mut room = room();
        room.report_download(progress(0.1), 0);
        room.report_download(progress(0.2), 100);
        room.report_download(progress(0.3), 200);
        assert_eq!(sent_progress(&mut room), vec![progress(0.1)]);
        room.tick(260);
        assert_eq!(sent_progress(&mut room), vec![progress(0.3)]);
    }

    #[test]
    fn a_state_change_flushes_that_pieces_pending_tick_first() {
        let mut room = room();
        room.report_download(progress(0.1), 0);
        room.report_download(progress(0.9), 50);
        let finished = json!({ "type": "download-finished", "pieceType": "stage", "pieceVersions": { "logic": "l", "media": "m" } });
        room.report_download(finished.clone(), 60);
        assert_eq!(
            sent_progress(&mut room),
            vec![progress(0.1), progress(0.9), finished]
        );
    }

    #[test]
    fn rejects_player_indexes_that_arent_0_to_n_minus_1() {
        let error = Room::new(RoomSetup {
            machines: vec![RoomMachine {
                public_key: "a".into(),
                player_count: 1,
            }],
            own_public_key: "a".into(),
            player_selections: json!({ "1": {} }),
            lock: json!({}),
            game_controlled: json!({}),
            secrets: RoomSecrets {
                commit_key: [1; 32],
                random_seed: [2; 16],
                iv: [3; 12],
            },
            now_ms: 0,
        })
        .err()
        .unwrap();
        assert_eq!(error.to_string(), "Invalid Player Indexes");
    }

    #[test]
    fn a_job_that_outlives_the_room_is_dropped_quietly() {
        let mut room = room();
        room.socket_closed("relay went away");
        assert!(room.is_finished());
        room.complete_selection(1, Ok(json!({}))).unwrap();
        room.complete_download(1, Ok(json!({})), 0).unwrap();
        // But completing a job while the room is in another live state is
        // still the caller's mistake.
        assert!(self::room().complete_selection(1, Ok(json!({}))).is_err());
    }
}
