import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { spawn as spawnProcess } from "node:child_process";
import { join as pathJoin } from "node:path";

// Each browser gets a fresh throwaway profile so several agents' clients on
// one machine don't share cookies/localStorage.
const BROWSERS: Array<{
  name: string,
  bin: string,
  args: (locations: { url: string, profileDir: string }) => string[]
}> = [
  {
    name: "firefox",
    bin: "firefox",
    args: ({ url, profileDir }) => ["--no-remote", "--profile", profileDir, "--private-window", url],
  },
  {
    name: "chrome",
    bin: "google-chrome",
    args: ({ url, profileDir }) => [`--user-data-dir=${profileDir}`, "--incognito", url],
  },
];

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
  const locations = {
    url,
    // One folder for all attempts - a failed spawn never started the browser,
    // so the folder is still empty for the next one to use.
    profileDir: await mkdtemp(pathJoin(tmpdir(), "roster-lock-browser-profile-"))
  };
  for(const browser of BROWSERS){
    try {
      await trySpawn(browser.bin, browser.args(locations));
    }catch(e){
      continue;
    }
    console.log(`${browser.name} opened client at ${url}`);
    return true;
  }
  console.log(`No supported browser found - open ${url} yourself`);
  return false;
}
