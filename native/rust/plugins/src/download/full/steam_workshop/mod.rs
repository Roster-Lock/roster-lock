//! `steam-workshop://<appId>/<publishedFileId>` - Steam Workshop items, for
//! games that ship on Steam.
//!
//! The game initializes Steam itself and hands this plugin its
//! `steamworks::Client`. Items download on demand: no subscription, and no
//! need for the game to pump `run_callbacks` - the plugin calls
//! `DownloadItem` and polls the item's state until Steam has installed it,
//! then copies the files out of Steam's folder into the piece store.
//!
//! Things a game developer has to know:
//! - **Workshop only serves an item's latest version.** Once its author
//!   updates it, a roster lock pinning the old version can't get it from
//!   Steam any more and the download fails with
//!   `roster_lock_core::pieces::VERSION_MISMATCH`. Listing a second source
//!   (e.g. the piece on the Roster Lock website) after the Workshop one lets
//!   it fall back.
//! - Steam rewrites its own folder whenever an item updates, which is why
//!   the files are copied out rather than used in place.
//! - The item has to belong to the running game's app id, and players need
//!   to be able to see it (public or unlisted - a private item downloads
//!   only for its owner).
//! - `libsteam_api` (.so/.dll/.dylib) has to ship next to the game binary;
//!   the steamworks crate links against it but doesn't copy it.

use roster_lock_core::pieces::FullDownload;
use roster_lock_core::Error;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const SCHEME: &str = "steam-workshop://";

/// An item's Steam state (`EItemState` flags).
pub mod item_state {
    pub const INSTALLED: u32 = 4;
    pub const NEEDS_UPDATE: u32 = 8;
    pub const DOWNLOADING: u32 = 16;
    pub const DOWNLOAD_PENDING: u32 = 32;
    pub const BUSY: u32 = NEEDS_UPDATE | DOWNLOADING | DOWNLOAD_PENDING;
}

/// The part of Steam's UGC API this plugin uses. `steamworks::Client`
/// implements it; tests use a fake.
pub trait Workshop: Send + Sync {
    /// The running game's app id.
    fn app_id(&self) -> u32;
    /// Starts (or refreshes) a download at high priority. False if Steam
    /// wouldn't start it - an invalid id, or the user isn't logged on.
    fn download_item(&self, item: u64) -> bool;
    /// `EItemState` flags; see [`item_state`].
    fn item_state(&self, item: u64) -> u32;
    /// (bytes downloaded, bytes total) while downloading.
    fn item_download_info(&self, item: u64) -> Option<(u64, u64)>;
    /// The folder an installed item is in.
    fn item_install_folder(&self, item: u64) -> Option<PathBuf>;
}

impl Workshop for steamworks::Client {
    fn app_id(&self) -> u32 {
        self.utils().app_id().0
    }

    fn download_item(&self, item: u64) -> bool {
        self.ugc()
            .download_item(steamworks::PublishedFileId(item), true)
    }

    fn item_state(&self, item: u64) -> u32 {
        self.ugc()
            .item_state(steamworks::PublishedFileId(item))
            .bits()
    }

    fn item_download_info(&self, item: u64) -> Option<(u64, u64)> {
        self.ugc()
            .item_download_info(steamworks::PublishedFileId(item))
    }

    fn item_install_folder(&self, item: u64) -> Option<PathBuf> {
        self.ugc()
            .item_install_info(steamworks::PublishedFileId(item))
            .map(|info| PathBuf::from(info.folder))
    }
}

pub struct SteamWorkshop {
    workshop: Box<dyn Workshop>,
    /// How often the item's state is checked while it downloads.
    pub poll_interval: Duration,
    /// Give up when neither the item's state nor its progress has changed
    /// for this long.
    pub stall_timeout: Duration,
    /// How long an item may sit neither installed nor downloading before
    /// that counts as Steam having dropped the download (it can take a
    /// moment to queue it).
    pub idle_grace: Duration,
}

impl SteamWorkshop {
    /// Downloads through the game's Steam client.
    pub fn new(client: steamworks::Client) -> Self {
        Self::with_workshop(Box::new(client))
    }

    pub fn with_workshop(workshop: Box<dyn Workshop>) -> Self {
        SteamWorkshop {
            workshop,
            poll_interval: Duration::from_millis(100),
            stall_timeout: Duration::from_secs(120),
            idle_grace: Duration::from_secs(2),
        }
    }

    /// Waits for Steam to install `item`, reporting progress, and returns
    /// its folder.
    fn wait_installed(&self, item: u64, progress: &mut dyn FnMut(f64)) -> Result<PathBuf, Error> {
        if !self.workshop.download_item(item) {
            return Err(Error::new(format!(
                "Steam wouldn't download Workshop item {item} - is the Steam user logged on?"
            )));
        }
        let mut last = None;
        let mut last_change = Instant::now();
        let mut idle_since: Option<Instant> = None;
        let mut reported: Option<f64> = None;
        loop {
            let state = self.workshop.item_state(item);
            let info = self.workshop.item_download_info(item);
            // DownloadItem sets DOWNLOAD_PENDING before it returns, so an
            // INSTALLED state without it is up to date, not a stale copy.
            if state & item_state::INSTALLED != 0 && state & item_state::BUSY == 0 {
                break;
            }
            if state & item_state::BUSY == 0 {
                let since = *idle_since.get_or_insert_with(Instant::now);
                if since.elapsed() >= self.idle_grace {
                    return Err(Error::new(format!(
                        "Steam stopped downloading Workshop item {item} - it may have been removed or made private, or this user can't see it"
                    )));
                }
            } else {
                idle_since = None;
            }
            if let Some((done, total)) = info.filter(|(_, total)| *total > 0) {
                let fraction = done as f64 / total as f64;
                if reported != Some(fraction) {
                    reported = Some(fraction);
                    progress(fraction);
                }
            }
            if last != Some((state, info)) {
                last = Some((state, info));
                last_change = Instant::now();
            } else if last_change.elapsed() >= self.stall_timeout {
                return Err(Error::new(format!(
                    "Steam made no progress downloading Workshop item {item} for {}s",
                    self.stall_timeout.as_secs()
                )));
            }
            std::thread::sleep(self.poll_interval);
        }
        progress(1.0);
        self.workshop.item_install_folder(item).ok_or_else(|| {
            Error::new(format!(
                "Steam installed Workshop item {item} but gave no folder"
            ))
        })
    }
}

/// `steam-workshop://<appId>/<publishedFileId>` as (app id, item id).
pub fn parse_url(url: &str) -> Option<(u32, u64)> {
    let (app, item) = url.strip_prefix(SCHEME)?.split_once('/')?;
    let item = item.strip_suffix('/').unwrap_or(item);
    Some((app.parse().ok()?, item.parse().ok()?))
}

/// Every regular file under `root` (symlinks aren't followed), relative to
/// it and "/"-separated, sorted.
fn files_under(root: &Path) -> std::io::Result<Vec<String>> {
    fn walk(root: &Path, dir: &Path, out: &mut Vec<String>) -> std::io::Result<()> {
        for entry in std::fs::read_dir(dir)? {
            let entry = entry?;
            let kind = entry.file_type()?;
            let path = entry.path();
            if kind.is_dir() {
                walk(root, &path, out)?;
            } else if kind.is_file() {
                let relative = path.strip_prefix(root).unwrap_or(&path);
                let parts: Vec<String> = relative
                    .components()
                    .map(|c| c.as_os_str().to_string_lossy().into_owned())
                    .collect();
                out.push(parts.join("/"));
            }
        }
        Ok(())
    }
    let mut out = Vec::new();
    walk(root, root, &mut out)?;
    out.sort();
    Ok(out)
}

impl FullDownload for SteamWorkshop {
    fn name(&self) -> &str {
        "steam-workshop"
    }

    fn handles(&self, url: &str) -> bool {
        parse_url(url).is_some()
    }

    fn fetch(
        &self,
        url: &str,
        progress: &mut dyn FnMut(f64),
        file: &mut dyn FnMut(&str, &mut dyn Read) -> Result<(), Error>,
    ) -> Result<(), Error> {
        let (app, item) =
            parse_url(url).ok_or_else(|| Error::new(format!("Not a Steam Workshop url: {url}")))?;
        let running = self.workshop.app_id();
        if app != running {
            return Err(Error::new(format!(
                "Workshop item {item} belongs to Steam app {app}, but this game is app {running}"
            )));
        }
        let folder = self.wait_installed(item, progress)?;
        if !folder.is_dir() {
            return Err(Error::new(format!(
                "Workshop item {item} is a legacy single-file item, which isn't supported"
            )));
        }
        let io = |e: std::io::Error| Error::new(format!("{}: {e}", folder.display()));
        for path in files_under(&folder).map_err(io)? {
            let mut contents = std::fs::File::open(folder.join(&path)).map_err(io)?;
            file(&path, &mut contents)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::item_state::*;
    use super::*;
    use std::collections::{BTreeMap, VecDeque};
    use std::sync::Mutex;

    /// One poll: (state flags, download info).
    type Poll = (u32, Option<(u64, u64)>);
    /// What a fetch did: its result, progress reports and files.
    type Fetched = (Result<(), String>, Vec<f64>, BTreeMap<String, Vec<u8>>);

    /// Plays back a scripted list of (state, download info) polls; the last
    /// one repeats.
    struct Fake {
        app: u32,
        starts: bool,
        polls: Mutex<VecDeque<Poll>>,
        current: Mutex<Poll>,
        folder: Option<PathBuf>,
    }

    impl Fake {
        fn new(polls: &[Poll], folder: Option<PathBuf>) -> Fake {
            Fake {
                app: 480,
                starts: true,
                polls: Mutex::new(polls.iter().copied().collect()),
                current: Mutex::new((0, None)),
                folder,
            }
        }

        fn advance(&self) -> Poll {
            let mut current = self.current.lock().unwrap();
            if let Some(next) = self.polls.lock().unwrap().pop_front() {
                *current = next;
            }
            *current
        }
    }

    impl Workshop for Fake {
        fn app_id(&self) -> u32 {
            self.app
        }
        fn download_item(&self, _item: u64) -> bool {
            self.starts
        }
        fn item_state(&self, _item: u64) -> u32 {
            self.advance().0
        }
        fn item_download_info(&self, _item: u64) -> Option<(u64, u64)> {
            self.current.lock().unwrap().1
        }
        fn item_install_folder(&self, _item: u64) -> Option<PathBuf> {
            self.folder.clone()
        }
    }

    fn plugin(fake: Fake) -> SteamWorkshop {
        let mut plugin = SteamWorkshop::with_workshop(Box::new(fake));
        plugin.poll_interval = Duration::ZERO;
        plugin.stall_timeout = Duration::from_millis(50);
        plugin.idle_grace = Duration::from_millis(20);
        plugin
    }

    fn temp_folder(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "roster-lock-steam-workshop-{name}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("hero.def"), b"[Info]").unwrap();
        std::fs::write(dir.join("sub").join("hero.sff"), b"sprites").unwrap();
        dir
    }

    fn fetch(plugin: &SteamWorkshop, url: &str) -> Fetched {
        let (mut progress, mut files) = (Vec::new(), BTreeMap::new());
        let result = plugin
            .fetch(url, &mut |p| progress.push(p), &mut |path, contents| {
                let mut bytes = Vec::new();
                contents.read_to_end(&mut bytes).unwrap();
                files.insert(path.to_string(), bytes);
                Ok(())
            })
            .map_err(|e| e.to_string());
        (result, progress, files)
    }

    #[test]
    fn parses_urls() {
        assert_eq!(
            parse_url("steam-workshop://480/3863869578"),
            Some((480, 3863869578))
        );
        assert_eq!(parse_url("steam-workshop://480/12/"), Some((480, 12)));
        assert_eq!(parse_url("steam-workshop://480"), None);
        assert_eq!(parse_url("steam-workshop://x/12"), None);
        assert_eq!(parse_url("https://480/12"), None);
    }

    #[test]
    fn copies_the_item_once_steam_has_installed_it() {
        let folder = temp_folder("copies");
        let fake = Fake::new(
            &[
                (INSTALLED | DOWNLOAD_PENDING, Some((0, 0))),
                (INSTALLED | NEEDS_UPDATE | DOWNLOADING, Some((0, 64))),
                (INSTALLED | NEEDS_UPDATE | DOWNLOADING, Some((32, 64))),
                (INSTALLED, Some((0, 0))),
            ],
            Some(folder.clone()),
        );
        let (result, progress, files) = fetch(&plugin(fake), "steam-workshop://480/7");
        result.unwrap();
        assert_eq!(progress, vec![0.0, 0.5, 1.0]);
        assert_eq!(
            files.keys().cloned().collect::<Vec<_>>(),
            vec!["hero.def".to_string(), "sub/hero.sff".to_string()]
        );
        assert_eq!(files["sub/hero.sff"], b"sprites");
        let _ = std::fs::remove_dir_all(folder);
    }

    #[test]
    fn refuses_items_of_another_app() {
        let (result, ..) = fetch(&plugin(Fake::new(&[], None)), "steam-workshop://570/7");
        assert!(result.unwrap_err().contains("belongs to Steam app 570"));
    }

    #[test]
    fn fails_when_steam_wont_start() {
        let mut fake = Fake::new(&[], None);
        fake.starts = false;
        let (result, ..) = fetch(&plugin(fake), "steam-workshop://480/7");
        assert!(result.unwrap_err().contains("logged on"));
    }

    #[test]
    fn fails_when_steam_drops_the_download() {
        let fake = Fake::new(&[(DOWNLOAD_PENDING, None), (0, None)], None);
        let (result, ..) = fetch(&plugin(fake), "steam-workshop://480/7");
        assert!(result.unwrap_err().contains("stopped downloading"));
    }

    #[test]
    fn gives_up_when_the_download_stalls() {
        let fake = Fake::new(&[(DOWNLOADING, Some((10, 64)))], None);
        let (result, ..) = fetch(&plugin(fake), "steam-workshop://480/7");
        assert!(result.unwrap_err().contains("no progress"));
    }
}
