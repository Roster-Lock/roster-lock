import { readFile, readdir, stat } from "node:fs/promises";
import { join as pathJoin } from "node:path";
import { HTTPRequestHandler, HTTPError, jsonBody } from "../../utils/http-router";
import { pickFile, NoFilePickerAvailable } from "../../utils/pick-file";
import { resolveWithinRoot } from "./resolve-within-root";
import { FileSystemEnv } from "./env";

// Opens a native OS file-picker on match-agent's own host, same reasoning
// as game-launcher/settings.ts's pickGameLauncherBinaryLocation: a browser
// <input type="file"> can report a filename but never an absolute
// filesystem path. Left in place as a convenience for keyboard/mouse
// players even though pages/PreviewRoster itself now defaults to
// OnScreenFileDialog (gamepad-reachable, which a native dialog never can
// be - see docs/decisions, or just GlobalNavContext's own comments).
// Whatever path this returns still has to pass readRosterLock's own
// resolveWithinRoot check to actually be read, same as a manually-typed
// path would.
export const pickRosterLockFile: HTTPRequestHandler = async function(this: FileSystemEnv, { req, res }){
  const body = await jsonBody(req).catch(() => ({}));
  const startPath = typeof body.startPath === "string" ? body.startPath : this.rosterLockFolder;

  let path: string | null;
  try {
    path = await pickFile("Roster Lock", ".roster-lock.json", startPath);
  } catch(e){
    if(e instanceof NoFilePickerAvailable) throw new HTTPError(400, e.message);
    throw e;
  }

  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(path === null ? { cancelled: true } : { path }));
};

// Reads+parses one roster-lock file. `path` must already have passed
// resolveWithinRoot. Throws an HTTPError whose message says why the file
// isn't usable.
async function loadRosterLockFile(path: string): Promise<Record<string, unknown>> {
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch(e){
    const code = (e as NodeJS.ErrnoException).code;
    if(code === "ENOENT") throw new HTTPError(404, `No file at ${path}`);
    if(code === "EISDIR") throw new HTTPError(400, `${path} is a directory, not a file`);
    throw new HTTPError(400, `Could not read ${path}: ${(e as Error).message}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch(e){
    throw new HTTPError(400, `${path} is not valid JSON: ${(e as Error).message}`);
  }

  // Light, boundary-only validation - just enough to catch "this is some
  // other JSON file" early with a clear message, not a full schema check
  // (there's no runtime validator for RosterLockV1Config in @roster-lock/types
  // today - SelectionBoard itself is the real consumer of this shape).
  if(
    typeof parsed !== "object" || parsed === null
    || !("engine" in parsed) || !("rosters" in parsed)
  ){
    throw new HTTPError(400, `${path} doesn't look like a roster-lock config (missing engine/rosters)`);
  }
  return parsed as Record<string, unknown>;
}

// Reads+parses a roster-lock config straight off match-agent's own host
// disk, for pages/PreviewRoster to open a SelectionBoard against without
// any matchmaker/room involved at all - the only other way SelectionBoard
// ever gets a rosterConfig today is via a live bridge.requestSelection
// (see MatchMakingPage's pendingLightbox). Bounded to this.rosterLockFolder
// - see resolve-within-root.ts for why.
export const readRosterLock: HTTPRequestHandler = async function(this: FileSystemEnv, { res }, routeInfo){
  const requestedPath = routeInfo.url.searchParams.get("path");
  if(!requestedPath) throw new HTTPError(400, "Missing path query parameter");
  const parsed = await loadRosterLockFile(resolveWithinRoot(this.rosterLockFolder, requestedPath));
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(parsed));
};

export type RosterLockFileSummary =
  | { name: string, path: string, status: "valid", title: string, engine: { name: string, version: string } }
  | { name: string, path: string, status: "invalid", reason: string }
  | { name: string, path: string, status: "other" };

function stringField(value: unknown, key: string): string {
  if(typeof value !== "object" || value === null) return "";
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "string" ? field : "";
}

// Every file directly inside this.rosterLockFolder (no subfolders, no
// dotfiles), each with enough of its contents read to show validity and
// filter by engine in OnScreenFileDialog - without the client fetching
// every file one at a time. Non-.json files are listed as "other" without
// being read.
export const listRosterLocks: HTTPRequestHandler = async function(this: FileSystemEnv, { res }){
  const root = resolveWithinRoot(this.rosterLockFolder, null);

  let names: Array<string>;
  try {
    names = await readdir(root);
  } catch(e){
    const code = (e as NodeJS.ErrnoException).code;
    if(code === "ENOENT") throw new HTTPError(404, `The roster-lock folder ${root} doesn't exist`);
    throw new HTTPError(400, `Could not list ${root}: ${(e as Error).message}`);
  }

  const files: Array<RosterLockFileSummary> = [];
  for(const name of names.sort((a, b) => a.localeCompare(b))){
    if(name.startsWith(".")) continue;
    const path = pathJoin(root, name);
    try {
      if(!(await stat(path)).isFile()) continue;
    } catch {
      continue; // Broken symlink, permission error, etc - just skip it.
    }

    if(!name.toLowerCase().endsWith(".json")){
      files.push({ name, path, status: "other" });
      continue;
    }
    try {
      const parsed = await loadRosterLockFile(path);
      files.push({
        name, path, status: "valid",
        title: stringField(parsed, "title"),
        engine: { name: stringField(parsed.engine, "name"), version: stringField(parsed.engine, "version") },
      });
    } catch(e){
      files.push({ name, path, status: "invalid", reason: (e as Error).message });
    }
  }

  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ path: root, files }));
};
