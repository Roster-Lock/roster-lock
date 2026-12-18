//! Script runners, one per language.

#[cfg(feature = "untrusted-script-lua")]
pub mod lua;

#[cfg(feature = "untrusted-script-ts")]
pub mod ts;

use roster_lock_core::selection::ScriptRunner;
use roster_lock_core::Error;
use serde_json::Value;

/// Picks a runner by the entry script's extension, as the TS runtime does.
/// A lock whose script no runner here handles fails with "Cannot run script
/// of type ...", so machines never quietly disagree.
#[derive(Default)]
pub struct ByExtension {
    pub runners: Vec<(&'static [&'static str], Box<dyn ScriptRunner>)>,
}

impl ByExtension {
    pub fn with(
        mut self,
        extensions: &'static [&'static str],
        runner: impl ScriptRunner + 'static,
    ) -> Self {
        self.runners.push((extensions, Box::new(runner)));
        self
    }

    /// Every extension some runner handles, with the dot (".lua").
    pub fn extensions(&self) -> Vec<&'static str> {
        self.runners
            .iter()
            .flat_map(|(exts, _)| exts.iter().copied())
            .collect()
    }
}

impl ScriptRunner for ByExtension {
    fn run(
        &mut self,
        config: &Value,
        random_seeds: &[String],
        purpose: &Value,
        entry: &Value,
    ) -> Result<Value, Error> {
        let src = entry["src"]
            .as_str()
            .ok_or_else(|| Error::new("script ref needs a src"))?;
        let runner = self
            .runners
            .iter_mut()
            .find(|(exts, _)| exts.iter().any(|ext| src.ends_with(ext)))
            .ok_or_else(|| Error::new(format!("Cannot run script of type {src}")))?;
        runner.1.run(config, random_seeds, purpose, entry)
    }
}
