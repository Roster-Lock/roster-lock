//! Reaching a relay (room protocol section 3): the signed query a machine
//! authenticates with, the room URLs, and the machine list. Plain string
//! work - fetching and connecting are the caller's.

use crate::crypto;
use crate::room::RoomMachine;
use crate::Error;
use serde_json::Value;

/// The query string a machine signs into the room routes (WebSocket,
/// `/machines`, `/plugin-manifest`): `room`, `t`, `pk`, `sig`. The relay
/// accepts it for 30 seconds after `timestamp_ms` (and 10 before).
pub fn auth_query(
    room_id: &str,
    private_key_hex: &str,
    timestamp_ms: i64,
) -> Result<String, Error> {
    let public_key = crypto::public_key_hex(private_key_hex)?;
    let signature = crypto::sign(
        private_key_hex,
        &crypto::room_auth_message(room_id, &public_key, timestamp_ms),
    )?;
    // Room ids are UUIDs and the rest is hex or digits: nothing to escape.
    Ok(format!(
        "room={room_id}&t={timestamp_ms}&pk={public_key}&sig={signature}"
    ))
}

/// `http(s)://host[:port]` with no trailing slash, as the relay's base URL.
fn base(relay_url: &str) -> Result<&str, Error> {
    let trimmed = relay_url.trim_end_matches('/');
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        Ok(trimmed)
    } else {
        Err(Error::new(format!(
            "relay URL must be http(s)://..., got {relay_url}"
        )))
    }
}

/// `GET` this for the room's machines.
pub fn machines_url(relay_url: &str, room_id: &str, query: &str) -> Result<String, Error> {
    Ok(format!(
        "{}/api/v1/room/{room_id}/machines?{query}",
        base(relay_url)?
    ))
}

/// Open a WebSocket to this to join the room: `wss://` for an `https://`
/// relay, `ws://` otherwise.
pub fn room_websocket_url(relay_url: &str, room_id: &str, query: &str) -> Result<String, Error> {
    let base = base(relay_url)?;
    let ws_base = match base.strip_prefix("https://") {
        Some(rest) => format!("wss://{rest}"),
        None => format!("ws://{}", &base["http://".len()..]),
    };
    Ok(format!("{ws_base}/api/v1/room/{room_id}?{query}"))
}

/// The `/machines` response: the room's machines in the matchmaker's order.
pub fn parse_machines(body: &str) -> Result<Vec<RoomMachine>, Error> {
    let value: Value = serde_json::from_str(body)
        .map_err(|e| Error::new(format!("machines response isn't JSON: {e}")))?;
    value
        .as_array()
        .ok_or_else(|| Error::new("machines response must be an array"))?
        .iter()
        .map(|machine| {
            Ok(RoomMachine {
                public_key: machine["publicKey"]
                    .as_str()
                    .ok_or_else(|| Error::new("machine without a publicKey"))?
                    .to_string(),
                player_count: machine["playerCount"]
                    .as_u64()
                    .ok_or_else(|| Error::new("machine without a playerCount"))?
                    as usize,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_room_urls() {
        assert_eq!(
            room_websocket_url("https://relay.example/", "r1", "q").unwrap(),
            "wss://relay.example/api/v1/room/r1?q"
        );
        assert_eq!(
            room_websocket_url("http://localhost:8787", "r1", "q").unwrap(),
            "ws://localhost:8787/api/v1/room/r1?q"
        );
        assert_eq!(
            machines_url("http://localhost:8787", "r1", "q").unwrap(),
            "http://localhost:8787/api/v1/room/r1/machines?q"
        );
        assert!(room_websocket_url("ftp://x", "r1", "q").is_err());
    }

    #[test]
    fn signs_a_verifiable_auth_query() {
        let private = "11".repeat(32);
        let query = auth_query("room-1", &private, 1765000000000).unwrap();
        let params: std::collections::HashMap<&str, &str> =
            query.split('&').filter_map(|p| p.split_once('=')).collect();
        let message = crypto::room_auth_message("room-1", params["pk"], 1765000000000);
        assert!(crypto::verify(params["pk"], params["sig"], &message));
        assert_eq!(params["t"], "1765000000000");
    }
}
