import { IPluginManager } from "@roster-lock/plugin-runtime";
import { PlatformTarget } from "@roster-lock/types";
import { IFolderDB } from "./handle-room/version-1/globals/FolderDB/types";

// Run at `listen` startup, before the server takes any room: brings every
// installed game launcher that can download its own game (getBinary) up to
// its latest supported release on this host, so a match never starts
// without a binary and players who all restarted recently share a build.
// Same rule as the client's ensureLatestBinary: titles, not ids, decide
// "already current" (see ikemen-go's version.ts). Failures only warn - an
// offline player keeps whatever build they have.
export async function syncGameLauncherBinaries(
  pluginRuntime: IPluginManager, fileDB: Pick<IFolderDB, "recordBinaryDownloaded">,
  target: PlatformTarget = { platform: process.platform, arch: process.arch } as PlatformTarget,
): Promise<void> {
  const launchers = await pluginRuntime.gameLauncher.listAvailable();
  await Promise.all(launchers.map(async (launcher)=>{
    if(!launcher.downloadable || !launcher.support.supported) return;
    const { pluginName } = launcher;
    try {
      const { binaryLocation: configured } = await pluginRuntime.gameLauncher.getLocalSettings(pluginName);
      if(configured && await isCurrent(pluginRuntime, pluginName, configured, target)) return;

      console.log(`Downloading the game for ${pluginName}...`);
      // getBinary stores the new binaryLocation in the plugin's settings itself.
      const { binaryLocation } = await pluginRuntime.gameLauncher.getBinary(pluginName, target);
      await fileDB.recordBinaryDownloaded(pluginName, binaryLocation);
      console.log(`Downloaded the game for ${pluginName}: ${binaryLocation}`);
    } catch(e){
      console.warn(`Couldn't update the game for ${pluginName}, keeping what's installed: ${(e as Error).message}`);
    }
  }));
}

async function isCurrent(
  pluginRuntime: IPluginManager, pluginName: string, binaryLocation: string, target: PlatformTarget,
): Promise<boolean> {
  let local: { title: string };
  try {
    local = await pluginRuntime.gameLauncher.getLocalVersion(pluginName, binaryLocation, target);
  } catch {
    // Unreadable (moved, deleted, half-extracted) - replace it.
    return false;
  }
  // Throws when the latest release can't be checked (offline) - the caller
  // keeps the configured build in that case rather than re-downloading.
  const supported = await pluginRuntime.gameLauncher.getSupportedVersion(pluginName, binaryLocation);
  return local.title === supported.title;
}
