import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { spawn as spawnProcess } from "node:child_process";
import { isAbsolute, join as pathJoin } from "node:path";

// Sandboxed browsers (snap and Flatpak) get their own private /tmp, so a
// profile made in the host's /tmp is invisible to them ("Your Firefox profile
// cannot be loaded"). Each sandbox has a per-app folder in the user's home
// that both the host and the app see at the same path - the profile goes
// there instead.
type Sandbox = { kind: "snap", name: string } | { kind: "flatpak", appId: string };

// /snap on Ubuntu/Debian, /var/lib/snapd/snap on Fedora/Arch.
const SNAP_MOUNT_DIRS = ["/snap", "/var/lib/snapd/snap"];
const FLATPAK_INSTALL_DIRS = [pathJoin(homedir(), ".local/share/flatpak/app"), "/var/lib/flatpak/app"];

function isSandboxInstalled(sandbox: Sandbox){
  return sandbox.kind === "snap"
    ? SNAP_MOUNT_DIRS.some((dir) => existsSync(pathJoin(dir, sandbox.name)))
    : FLATPAK_INSTALL_DIRS.some((dir) => existsSync(pathJoin(dir, sandbox.appId)));
}

// The sandboxed app's own data folder, or the OS temp dir when that package
// isn't installed (the binary, if any, is then a normal unsandboxed one).
// Created here because snapd/flatpak only make it on the app's first run.
async function sandboxDataDir(sandbox?: Sandbox){
  if(!sandbox || !isSandboxInstalled(sandbox)) return tmpdir();
  const dir = sandbox.kind === "snap"
    ? pathJoin(homedir(), "snap", sandbox.name, "common")
    : pathJoin(homedir(), ".var/app", sandbox.appId, "cache");
  await mkdir(dir, { recursive: true });
  return dir;
}

const PROFILE_PREFIX = "roster-lock-browser-profile-";
// A browser in use keeps writing files into its profile folder, which bumps
// the folder's mtime, so a day without changes means nothing is using it.
const STALE_PROFILE_AGE_MS = 24 * 60 * 60 * 1000;

// Nothing removes a profile when its browser closes, and unlike /tmp the
// sandbox folders (and Windows' %TEMP%) aren't cleared on reboot, so old
// profiles are swept from a folder before a new one is made in it.
// Best effort - a folder that can't be read or removed is left alone.
async function removeStaleProfiles(parent: string){
  let names: string[];
  try {
    names = await readdir(parent);
  }catch{
    return;
  }
  const cutoff = Date.now() - STALE_PROFILE_AGE_MS;
  await Promise.all(names.filter((name) => name.startsWith(PROFILE_PREFIX)).map(async (name) => {
    const dir = pathJoin(parent, name);
    try {
      if((await stat(dir)).mtimeMs < cutoff) await rm(dir, { recursive: true, force: true });
    }catch{
      // In use (Windows locks open files) or already gone.
    }
  }));
}

type BrowserArgs = (locations: { url: string, profileDir: string }) => string[];

const chromiumStyleArgs = (privateFlag: string): BrowserArgs => ({ url, profileDir }) => [
  `--user-data-dir=${profileDir}`, "--no-first-run", "--no-default-browser-check", privateFlag, url
];
const chromiumArgs = chromiumStyleArgs("--incognito");
// Edge is Chromium-based but names its private mode InPrivate.
const edgeArgs = chromiumStyleArgs("--inprivate");

const firefoxArgs: BrowserArgs = ({ url, profileDir }) => [
  "--no-remote", "--profile", profileDir, "--private-window", url
];

// Firefox has no first-run flags; the same is done with prefs in the
// profile's user.js, which Firefox reads at startup.
const FIREFOX_PREFS: Record<string, string | boolean> = {
  "browser.shell.checkDefaultBrowser": false,
  "browser.aboutwelcome.enabled": false,
  "trailhead.firstrun.didSeeAboutWelcome": true,
  "startup.homepage_welcome_url": "",
  "startup.homepage_welcome_url.additional": "",
  "browser.startup.homepage_override.mstone": "ignore",
  "datareporting.policy.dataSubmissionPolicyBypassNotification": true,
};

function prepareFirefoxProfile(profileDir: string){
  return writeFile(
    pathJoin(profileDir, "user.js"),
    Object.entries(FIREFOX_PREFS)
      .map(([key, value]) => `user_pref(${JSON.stringify(key)}, ${JSON.stringify(value)});\n`)
      .join("")
  );
}

type Browser = {
  name: string,
  bin: string,
  args: BrowserArgs,
  // Where the throwaway profile folder goes; see sandboxDataDir.
  sandbox?: Sandbox,
  // Only tried when its sandbox package is installed - for launchers like
  // `flatpak run` that start fine and only then fail on a missing app.
  requiresSandbox?: boolean,
  // Seeds the fresh profile folder before launch.
  prepareProfile?: (profileDir: string) => Promise<void>,
};

// Flatpak apps aren't on PATH; they're started through `flatpak run <id>`.
function flatpakBrowser(browser: Omit<Browser, "bin" | "sandbox" | "requiresSandbox">, appId: string): Browser {
  return {
    ...browser,
    name: `${browser.name} (flatpak)`,
    bin: "flatpak",
    args: (locations) => ["run", appId, ...browser.args(locations)],
    sandbox: { kind: "flatpak", appId },
    requiresSandbox: true,
  };
}

const FIREFOX = { name: "firefox", prepareProfile: prepareFirefoxProfile, args: firefoxArgs };
const CHROME = { name: "chrome", args: chromiumArgs };
const CHROMIUM = { name: "chromium", args: chromiumArgs };
const EDGE = { name: "edge", args: edgeArgs };

// One entry per place the browser may be installed.
function installedAt(browser: Omit<Browser, "bin">, bins: Array<string>): Array<Browser> {
  return bins.map((bin) => ({ ...browser, bin }));
}

// macOS apps aren't on PATH; the binary is inside the .app bundle, which
// lives in the system or the user's Applications folder.
function macBins(appName: string, binName: string){
  return ["/Applications", pathJoin(homedir(), "Applications")]
    .map((dir) => pathJoin(dir, `${appName}.app`, "Contents", "MacOS", binName));
}

// Windows browsers aren't on PATH either; they install under Program Files,
// or under the user's AppData for a per-user install (Chrome without admin).
function windowsBins(relativePath: string, roots: Array<"ProgramFiles" | "ProgramFiles(x86)" | "LOCALAPPDATA">){
  return roots.flatMap((root) => {
    const dir = process.env[root];
    return dir ? [pathJoin(dir, relativePath)] : [];
  });
}

// Each browser gets a fresh throwaway profile so several agents' clients on
// one machine don't share cookies/localStorage. Edge is last everywhere - it
// ships with every Windows 10/11, so it's the fallback there.
function browsersForPlatform(platform: NodeJS.Platform): Array<Browser> {
  switch(platform){
    case "darwin": return [
      ...installedAt(FIREFOX, macBins("Firefox", "firefox")),
      ...installedAt(CHROME, macBins("Google Chrome", "Google Chrome")),
      ...installedAt(CHROMIUM, macBins("Chromium", "Chromium")),
      ...installedAt(EDGE, macBins("Microsoft Edge", "Microsoft Edge")),
    ];
    case "win32": return [
      ...installedAt(FIREFOX, windowsBins("Mozilla Firefox\\firefox.exe", ["ProgramFiles", "ProgramFiles(x86)"])),
      ...installedAt(CHROME, windowsBins(
        "Google\\Chrome\\Application\\chrome.exe", ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"]
      )),
      ...installedAt(EDGE, windowsBins("Microsoft\\Edge\\Application\\msedge.exe", ["ProgramFiles(x86)", "ProgramFiles"])),
    ];
    default: return [
      { ...FIREFOX, bin: "firefox", sandbox: { kind: "snap", name: "firefox" } },
      flatpakBrowser(FIREFOX, "org.mozilla.firefox"),
      { ...CHROME, bin: "google-chrome" },
      flatpakBrowser(CHROME, "com.google.Chrome"),
      // Debian's deb, or on Ubuntu a stub that launches the snap.
      { ...CHROMIUM, bin: "chromium-browser", sandbox: { kind: "snap", name: "chromium" } },
      { ...CHROMIUM, bin: "chromium", sandbox: { kind: "snap", name: "chromium" } },
      flatpakBrowser(CHROMIUM, "org.chromium.Chromium"),
      { ...EDGE, bin: "microsoft-edge" },
      flatpakBrowser(EDGE, "com.microsoft.Edge"),
    ];
  }
}

// Resolves once the process has started, rejects if the binary can't be run
// (ENOENT when it isn't installed).
function trySpawn(bin: string, args: string[]){
  return new Promise<void>((resolve, reject) => {
    const child = spawnProcess(bin, args, { detached: true, stdio: "ignore" });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

export async function openIncognitoBrowser(url: string){
  const sweptParents = new Set<string>();
  for(const browser of browsersForPlatform(process.platform)){
    // A known install path that isn't there - skip it rather than make and
    // remove a profile folder for a spawn that can only fail.
    if(isAbsolute(browser.bin) && !existsSync(browser.bin)) continue;
    if(browser.requiresSandbox && browser.sandbox && !isSandboxInstalled(browser.sandbox)) continue;
    const parent = await sandboxDataDir(browser.sandbox);
    if(!sweptParents.has(parent)){
      sweptParents.add(parent);
      await removeStaleProfiles(parent);
    }
    const profileDir = await mkdtemp(pathJoin(parent, PROFILE_PREFIX));
    try {
      await browser.prepareProfile?.(profileDir);
      await trySpawn(browser.bin, browser.args({ url, profileDir }));
    }catch(e){
      await rm(profileDir, { recursive: true, force: true });
      continue;
    }
    console.log(`${browser.name} opened client at ${url}`);
    return true;
  }
  console.log(`No supported browser found - open ${url} yourself`);
  return false;
}
