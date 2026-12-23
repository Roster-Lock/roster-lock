import { createBranchHeadResolver } from "@roster-lock/utils";
import { Env } from "./types";

// The relay's plugin pin, from PLUGIN_MANIFEST_COMMIT:
// - unset: no pin, machines leave plugins as they are.
// - "main": the commit main of the official repo points at now, looked up
//   with git's ref advertisement and reused for a minute. Machines refuse a
//   pin whose manifest doesn't match main's, so following main means no
//   redeploy every time the manifest changes.
// - a full 40-character commit hash: that commit, fixed. Only a full hash: a
//   short one could become ambiguous. Machines still refuse it once main's
//   plugins move on.
// Each room copies the commit when it's created, so all its machines fetch
// exactly the same file even if main moves mid-room.

const OFFICIAL_REPO_GIT_URL = "https://github.com/Roster-Lock/roster-lock.git";
const MAIN_MAX_AGE_MS = 60_000;

type PinSetting =
  | { kind: "off" }
  | { kind: "fixed", commit: string }
  | { kind: "main", repoUrl: string };

export class PluginManifestUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PluginManifestUnavailableError";
  }
}

export function pluginManifestPinSetting(env: Env): PinSetting {
  const value = env.PLUGIN_MANIFEST_COMMIT;
  if (!value) return { kind: "off" };
  if (value === "main") return { kind: "main", repoUrl: env.PLUGIN_MANIFEST_REPO || OFFICIAL_REPO_GIT_URL };
  if (/^[0-9a-f]{40}$/.test(value)) return { kind: "fixed", commit: value };
  throw new Error(`PLUGIN_MANIFEST_COMMIT must be "main" or a full 40-character lowercase commit hash, got "${value}"`);
}

// One per isolate; recreated if the repo URL changes (it doesn't outside tests).
let mainResolver: { repoUrl: string, resolve: () => Promise<string> } | undefined;

export async function pluginManifestCommit(env: Env): Promise<string | null> {
  const setting = pluginManifestPinSetting(env);
  if (setting.kind === "off") return null;
  if (setting.kind === "fixed") return setting.commit;
  if (mainResolver?.repoUrl !== setting.repoUrl) {
    mainResolver = {
      repoUrl: setting.repoUrl,
      resolve: createBranchHeadResolver({ repoUrl: setting.repoUrl, branch: "main", maxAgeMs: MAIN_MAX_AGE_MS }),
    };
  }
  try {
    return await mainResolver.resolve();
  } catch (e) {
    throw new PluginManifestUnavailableError(`Couldn't look up the plugin manifest commit on main: ${(e as Error).message}`);
  }
}
