import { z } from "zod";
import {
  fetchPinnedManifest, syncPluginsToPinnedManifest, PluginMismatch, isCommitHash,
  comparePluginsToManifest, getInstalledPlugins,
} from "@roster-lock/plugin-runtime";
import { RelayPluginManifest } from "@roster-lock/types";
import { jsonBody, HTTPRequestHandler, HTTPError } from "../../utils/http-router";
import { V1Env } from "./globals/types";

// Relays pin a commit of the official repo's plugin-manifest.json, and every
// machine in a room installs exactly those plugin versions so they all run
// the same code (see plugin-runtime's pinned-manifest.ts).

export type PluginPinOptions = {
  // Raw-content base of the official repo; overridable for tests.
  repoUrl?: string,
  // Installs one "package@version"; overridable so tests don't need npm.
  install?: (pluginDir: string, packageSpec: string) => Promise<void>,
  // Skip the room-join plugin check entirely. Defaults to the
  // ROSTER_LOCK_SKIP_ROOM_PLUGIN_CHECK env var - for local testing, where
  // plugins come from `listen`'s startup sync (e.g. --local-plugins) and
  // won't match the relay's pin.
  skipRoomCheck?: boolean,
};

export const SKIP_ROOM_PLUGIN_CHECK_ENV = "ROSTER_LOCK_SKIP_ROOM_PLUGIN_CHECK";

export function shouldSkipRoomPluginCheck(options: PluginPinOptions = {}): boolean {
  if(options.skipRoomCheck !== undefined) return options.skipRoomCheck;
  const value = process.env[SKIP_ROOM_PLUGIN_CHECK_ENV]?.trim().toLowerCase();
  return value !== undefined && value !== "" && value !== "0" && value !== "false";
}

export type PluginPinResult = { commit: string | null, installed: Array<PluginMismatch> };

// One sync at a time per plugin folder - two rooms starting together
// mustn't run npm installs over each other.
const syncQueues = new Map<string, Promise<unknown>>();

export function ensurePinnedPlugins(
  pluginDir: string, commit: string | null, options: PluginPinOptions = {},
): Promise<PluginPinResult> {
  if(commit === null) return Promise.resolve({ commit: null, installed: [] });
  const previous = syncQueues.get(pluginDir) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(async () => {
    const manifest = await fetchPinnedManifest(commit, { repoUrl: options.repoUrl });
    const { installed } = await syncPluginsToPinnedManifest(pluginDir, manifest, options.install);
    return { commit, installed };
  });
  syncQueues.set(pluginDir, next);
  next.finally(() => {
    if(syncQueues.get(pluginDir) === next) syncQueues.delete(pluginDir);
  }).catch(() => {});
  return next;
}

// Temporary, until rooms negotiate plugin versions (docs/v2/road-to-2.0.md):
// joining a room only *checks* the installed plugins against the room's pin.
// Installing happens at `listen` startup (or a user-triggered sync), never
// mid-handshake - a mismatch fails the room and the player is told to update.
export async function checkPinnedPlugins(
  pluginDir: string, commit: string | null, options: Pick<PluginPinOptions, "repoUrl"> = {},
): Promise<Array<PluginMismatch>> {
  if(commit === null) return [];
  const manifest = await fetchPinnedManifest(commit, { repoUrl: options.repoUrl });
  return comparePluginsToManifest(getInstalledPlugins(pluginDir), manifest);
}

export const PLUGINS_OUT_OF_DATE_PREFIX = "Plugins out of date";

export function describePluginMismatches(mismatches: Array<PluginMismatch>): string {
  const detail = mismatches.map((m) => `${m.package} (installed ${m.installedVersion ?? "none"}, room needs ${m.pinnedVersion})`);
  return `${PLUGINS_OUT_OF_DATE_PREFIX}: ${detail.join(", ")}`;
}

export class PluginsOutOfDateError extends Error {
  constructor(public readonly mismatches: Array<PluginMismatch>){
    super(describePluginMismatches(mismatches));
    this.name = "PluginsOutOfDateError";
  }
}

const relayPinSchema: z.ZodType<RelayPluginManifest> = z.object({
  commit: z.string().nullable(),
});

// GET <relay>/<path>, where the relay answers { commit }. A relay that
// predates plugin pinning (404) counts as "no pin".
export async function fetchRelayPin(url: URL): Promise<string | null> {
  const response = await fetch(url.href);
  if(response.status === 404) return null;
  // The room's pin is per-room and authenticated - a 401/403 means the relay
  // didn't accept this machine for the room (its publicKey isn't one the
  // matchmaker registered, or the signature/timestamp is off), not a problem
  // with the manifest itself.
  if(response.status === 401 || response.status === 403){
    throw new Error(`Relay rejected this machine for the room (${response.status}) - its publicKey may not match the one the matchmaker registered`);
  }
  if(!response.ok) throw new Error(`Relay refused its plugin manifest pin (${response.status})`);
  const parsed = relayPinSchema.safeParse(await response.json());
  if(!parsed.success) throw new Error("Relay sent an invalid plugin manifest pin");
  const { commit } = parsed.data;
  if(commit !== null && !isCommitHash(commit)){
    throw new Error(`Relay pinned an invalid plugin manifest commit ${JSON.stringify(commit)}`);
  }
  return commit;
}

const syncRelaySchema = z.object({ relayUrl: z.string().url() }).strict();

// POST /v1/plugins/sync-relay { relayUrl } - call when joining a matchmaking
// queue on that relay, so slow installs happen before any room exists
// rather than inside a room's connect timeouts.
export const syncRelayPlugins: HTTPRequestHandler = async function(this: V1Env, { req, res }, _params, next){
  try {
    const parsed = syncRelaySchema.safeParse(await jsonBody(req));
    if(!parsed.success) throw new HTTPError(400, "Bad Form", parsed.error);
    const commit = await fetchRelayPin(new URL("/api/v1/plugin-manifest", parsed.data.relayUrl));
    const result = await ensurePinnedPlugins(this.pluginRuntime.pluginDir, commit, this.pluginPin);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(result));
  }catch(e){
    next(e);
  }
};
