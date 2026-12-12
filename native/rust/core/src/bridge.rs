//! The room's wire format (room protocol section 4): the request, response
//! and event messages of the TypeScript MessageBridge, one JSON object per
//! WebSocket text frame.
//!
//! Only the framing lives here. The machine only ever answers the relay's
//! requests, so there's no pending-request tracking, and the relay doesn't
//! use MessageBridge streams, so those aren't supported.

use crate::Error;
use serde_json::{json, Map, Value};

#[derive(Debug, Clone, PartialEq)]
pub enum Frame {
    /// `{ messageType: "request", id, path, value }` - must be answered with
    /// a Response carrying the same id.
    Request {
        id: String,
        path: String,
        value: Value,
    },
    /// `{ messageType: "response", id, valueType: "result" | "error", value }`.
    /// An error is a human-readable message.
    Response {
        id: String,
        result: Result<Value, String>,
    },
    /// `{ messageType: "event", path, value }` - fire and forget.
    Event { path: String, value: Value },
}

fn string_field(object: &Map<String, Value>, name: &str) -> Result<String, Error> {
    object
        .get(name)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| Error::new(format!("frame needs a string \"{name}\"")))
}

/// Exactly these keys, as the relay checks (its schema is strict); `value`
/// is required, as MessageBridge requires it.
fn check_keys(object: &Map<String, Value>, keys: &[&str]) -> Result<(), Error> {
    if object.len() == keys.len() && keys.iter().all(|key| object.contains_key(*key)) {
        Ok(())
    } else {
        Err(Error::new(format!(
            "frame must have exactly the keys {}",
            keys.join(", ")
        )))
    }
}

impl Frame {
    pub fn request(id: impl Into<String>, path: impl Into<String>, value: Value) -> Frame {
        Frame::Request {
            id: id.into(),
            path: path.into(),
            value,
        }
    }

    pub fn result(id: impl Into<String>, value: Value) -> Frame {
        Frame::Response {
            id: id.into(),
            result: Ok(value),
        }
    }

    pub fn error(id: impl Into<String>, message: impl Into<String>) -> Frame {
        Frame::Response {
            id: id.into(),
            result: Err(message.into()),
        }
    }

    pub fn event(path: impl Into<String>, value: Value) -> Frame {
        Frame::Event {
            path: path.into(),
            value,
        }
    }

    /// Parses one text frame, rejecting anything that isn't exactly one of
    /// the three message shapes.
    pub fn parse(text: &str) -> Result<Frame, Error> {
        let value: Value =
            serde_json::from_str(text).map_err(|e| Error::new(format!("frame isn't JSON: {e}")))?;
        let object = value
            .as_object()
            .ok_or_else(|| Error::new("frame must be a JSON object"))?;
        match object.get("messageType").and_then(Value::as_str) {
            Some("request") => {
                check_keys(object, &["messageType", "id", "path", "value"])?;
                Ok(Frame::Request {
                    id: string_field(object, "id")?,
                    path: string_field(object, "path")?,
                    value: object["value"].clone(),
                })
            }
            Some("response") => {
                check_keys(object, &["messageType", "id", "valueType", "value"])?;
                let id = string_field(object, "id")?;
                let value = object["value"].clone();
                let result = match object["valueType"].as_str() {
                    Some("result") => Ok(value),
                    Some("error") => Err(value
                        .as_str()
                        .map(str::to_string)
                        .unwrap_or_else(|| value.to_string())),
                    _ => {
                        return Err(Error::new(
                            "response valueType must be \"result\" or \"error\"",
                        ))
                    }
                };
                Ok(Frame::Response { id, result })
            }
            Some("event") => {
                check_keys(object, &["messageType", "path", "value"])?;
                Ok(Frame::Event {
                    path: string_field(object, "path")?,
                    value: object["value"].clone(),
                })
            }
            Some(other) => Err(Error::new(format!("unsupported messageType \"{other}\""))),
            None => Err(Error::new("frame needs a string \"messageType\"")),
        }
    }

    pub fn to_value(&self) -> Value {
        match self {
            Frame::Request { id, path, value } => {
                json!({ "messageType": "request", "id": id, "path": path, "value": value })
            }
            Frame::Response {
                id,
                result: Ok(value),
            } => {
                json!({ "messageType": "response", "id": id, "valueType": "result", "value": value })
            }
            Frame::Response {
                id,
                result: Err(message),
            } => {
                json!({ "messageType": "response", "id": id, "valueType": "error", "value": message })
            }
            Frame::Event { path, value } => {
                json!({ "messageType": "event", "path": path, "value": value })
            }
        }
    }

    /// The frame as WebSocket text.
    pub fn to_text(&self) -> String {
        self.to_value().to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_every_kind() {
        for frame in [
            Frame::request("r1", "user-selection", json!({})),
            Frame::result("r1", json!("commit")),
            Frame::error("r1", "Invalid State"),
            Frame::event(
                "download-progress",
                json!({ "type": "download-all-complete" }),
            ),
        ] {
            assert_eq!(Frame::parse(&frame.to_text()).unwrap(), frame);
        }
    }

    #[test]
    fn reads_the_relays_frames() {
        assert_eq!(
            Frame::parse(r#"{"id":"x","path":"ping","messageType":"request","value":"ping"}"#)
                .unwrap(),
            Frame::request("x", "ping", json!("ping"))
        );
        assert_eq!(
            Frame::parse(r#"{"messageType":"event","path":"error","value":"Machine left early"}"#)
                .unwrap(),
            Frame::event("error", json!("Machine left early"))
        );
    }

    #[test]
    fn rejects_anything_else() {
        for text in [
            "not json",
            "[]",
            r#"{"path":"ping","value":1}"#,
            r#"{"messageType":"request","path":"ping","value":1}"#,
            r#"{"messageType":"request","id":"x","path":"ping"}"#,
            r#"{"messageType":"request","id":"x","path":"ping","value":1,"extra":true}"#,
            r#"{"messageType":"response","id":"x","valueType":"maybe","value":1}"#,
            r#"{"messageType":"stream-attempt","id":"x","path":"p"}"#,
            r#"{"messageType":"event","path":7,"value":1}"#,
        ] {
            assert!(Frame::parse(text).is_err(), "{text}");
        }
    }

    #[test]
    fn writes_non_string_error_values_as_text() {
        let parsed = Frame::parse(
            r#"{"messageType":"response","id":"x","valueType":"error","value":{"code":1}}"#,
        )
        .unwrap();
        assert_eq!(parsed, Frame::error("x", r#"{"code":1}"#));
    }
}
