import semver from "semver";
import { fetchOfficialManifest, OfficialManifest } from "./official-manifest";
import { OFFICIAL_RAW_REPO_URL } from "./constants";

// Relays pin a commit of the official repo; every machine in a room installs
// exactly the plugin versions in plugin-manifest.json at that commit, so they
// all run the same code. The relay only supplies the hash - the machine
// fetches the file from the official repo itself, so a relay can't point it
// at anything roster-lock didn't publish.
//
// The pinned commit also has to be current: its plugins must be exactly the
// ones in main's manifest. Pinning main's latest commit always passes, and so
// does an older commit whose plugin list hasn't changed since; a commit that
// main has moved past is refused, so a relay can't hold rooms on old plugins.

export const OFFICIAL_PLUGIN_SCOPE = "@roster-lock/";

export function isCommitHash(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
}

export function manifestUrlAtRef(ref: string, repoUrl: string = OFFICIAL_RAW_REPO_URL){
  return `${repoUrl}/${ref}/plugin-manifest.json`;
}

export class PinnedManifestError extends Error {
  constructor(message: string){
    super(message);
    this.name = "PinnedManifestError";
  }
}

export type PinnedManifestOptions = {
  // Raw-content base of the official repo; overridable for tests.
  repoUrl?: string,
  // How long main's manifest is reused before fetching it again.
  mainCacheMs?: number,
};

// A manifest at a commit never changes, so it's fetched once per process.
const manifestsByCommit = new Map<string, Promise<OfficialManifest>>();
const mainCache = new Map<string, { fetchedAt: number, manifest: OfficialManifest }>();

// Main's manifest, refetched once the cached copy is older than maxAgeMs. If
// main can't be reached, the last copy fetched is still better than nothing;
// with no copy at all the pin can't be checked, so this throws.
async function latestMainManifest(repoUrl: string, maxAgeMs: number){
  const cached = mainCache.get(repoUrl);
  if(cached && Date.now() - cached.fetchedAt < maxAgeMs) return cached.manifest;
  try {
    const manifest = await fetchOfficialManifest(manifestUrlAtRef("main", repoUrl));
    mainCache.set(repoUrl, { fetchedAt: Date.now(), manifest });
    return manifest;
  }catch(e){
    if(!cached){
      throw new PinnedManifestError(`Couldn't fetch the plugin manifest on main to check the pinned commit against: ${(e as Error).message}`);
    }
    console.warn(`Couldn't refresh the plugin manifest on main, using the copy from ${new Date(cached.fetchedAt).toISOString()}: ${(e as Error).message}`);
    return cached.manifest;
  }
}

// Same packages at the same versions and priorities. `revoked` isn't
// compared - only main's copy of it is ever used.
function samePlugins(a: OfficialManifest["plugins"], b: OfficialManifest["plugins"]){
  const aNames = Object.keys(a);
  if(aNames.length !== Object.keys(b).length) return false;
  return aNames.every((name) => {
    const other = b[name];
    return other !== undefined && other.version === a[name].version && other.priority === a[name].priority;
  });
}

export async function fetchPinnedManifest(commit: string, options: PinnedManifestOptions = {}): Promise<OfficialManifest> {
  const repoUrl = options.repoUrl ?? OFFICIAL_RAW_REPO_URL;
  if(!isCommitHash(commit)){
    throw new PinnedManifestError(`Plugin manifest commit must be a full 40-character commit hash, got ${JSON.stringify(commit)}`);
  }

  const cacheKey = `${repoUrl}@${commit}`;
  let pending = manifestsByCommit.get(cacheKey);
  if(!pending){
    pending = fetchOfficialManifest(manifestUrlAtRef(commit, repoUrl));
    manifestsByCommit.set(cacheKey, pending);
    pending.catch(() => manifestsByCommit.delete(cacheKey));
  }
  const manifest = await pending;

  for(const packageName of Object.keys(manifest.plugins)){
    if(!packageName.startsWith(OFFICIAL_PLUGIN_SCOPE)){
      throw new PinnedManifestError(`Plugin manifest at ${commit} lists ${packageName}, which isn't an official ${OFFICIAL_PLUGIN_SCOPE} package`);
    }
  }

  const main = await latestMainManifest(repoUrl, options.mainCacheMs ?? 5 * 60_000);

  // Checked first since it's the more specific reason to refuse a pin.
  for(const [packageName, { version }] of Object.entries(manifest.plugins)){
    const bad = (main.revoked?.[packageName] ?? []).find((range) => semver.satisfies(version, range));
    if(bad){
      throw new PinnedManifestError(`Plugin manifest at ${commit} pins ${packageName}@${version}, which has been revoked (${bad})`);
    }
  }

  if(!samePlugins(manifest.plugins, main.plugins)){
    const changed = comparePluginsToManifest(
      Object.entries(manifest.plugins).map(([name, entry]) => ({ package: name, version: entry.version })),
      main,
    ).map((m) => `${m.package} ${m.installedVersion ?? "(none)"} -> ${m.pinnedVersion}`);
    const detail = changed.length > 0 ? `: ${changed.join(", ")}` : " (priorities or extra packages differ)";
    throw new PinnedManifestError(`Plugin manifest at ${commit} is out of date with main${detail}`);
  }
  return manifest;
}

// Defined in @roster-lock/types (the sync-relay response shares it).
import type { PluginMismatch } from "@roster-lock/types";
export type { PluginMismatch };

// Local and fast: what differs between the installed plugins and a pinned
// manifest. Exact versions - a newer plugin is as much a mismatch as an
// older one, since every machine in the room has to run the same code.
export function comparePluginsToManifest(
  installed: Array<{ package: string, version: string }>,
  manifest: OfficialManifest,
): Array<PluginMismatch> {
  const installedByName = new Map(installed.map((plugin) => [plugin.package, plugin.version]));
  const mismatches: Array<PluginMismatch> = [];
  for(const [packageName, { version }] of Object.entries(manifest.plugins)){
    const installedVersion = installedByName.get(packageName) ?? null;
    if(installedVersion !== version){
      mismatches.push({ package: packageName, installedVersion, pinnedVersion: version });
    }
  }
  return mismatches;
}

// For tests: forget cached manifests, including main's.
export function resetPinnedManifestCache(){
  manifestsByCommit.clear();
  mainCache.clear();
}
