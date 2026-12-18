//! `.json` config files.

use roster_lock_core::script::ConfigParser;
use serde_json::Value;

pub struct JsonConfig;

impl ConfigParser for JsonConfig {
    fn extensions(&self) -> &[&str] {
        &[".json"]
    }

    fn parse(&self, text: &str) -> Result<Value, String> {
        serde_json::from_str(text).map_err(|e| e.to_string())
    }
}
